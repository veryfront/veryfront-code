import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { tool, type ToolDefinition } from "#veryfront/tool";
import {
  createToolExposureCheckpoint,
  createToolExposurePlan,
  createToolExposureState,
  createToolSearchDefinition,
  listToolExposure,
  loadToolExposureNames,
  parseToolSearchNames,
  readStepToolExposure,
  readToolExposureContract,
  reserveStepToolNames,
  restoreToolExposureState,
  searchToolExposure,
  searchToolExposureMetadata,
  TOOL_SEARCH_TOOL_NAME,
} from "./tool-exposure.ts";
import { createProviderNativeToolExposureDefinitions } from "./provider-native-tool-inventory.ts";
import { markTrustedPlatformPolicyToolDefinition } from "./skill-policy-enforcement.ts";
import { sanitizeProviderToolSchema } from "./provider-tool-compat.ts";
import {
  inheritRuntimeProviderSchemaHiddenTool,
  markRuntimeProviderSchemaHiddenTool,
} from "./local-tool.ts";

it("browses executable metadata in bounded pages without loading schemas", () => {
  const state = createToolExposureState();
  const authorized = [
    definition("write_agent", "Write an agent"),
    definition("get_agent", "Read an agent"),
    definition("list_agents", "List agents"),
  ];
  const first = listToolExposure({ authorized, available: [authorized[1]!], limit: 2 });
  assertEquals(first.matches.map((entry) => [entry.name, entry.status]), [[
    "get_agent",
    "available",
  ], ["list_agents", "deferred"]]);
  assertEquals(first.nextCursor, "2");
  assertEquals(first.loadedCount, 0);
  assertEquals(state.loadedToolNames.size, 0);
  const second = listToolExposure({ authorized, limit: 2, cursor: first.nextCursor! });
  assertEquals(second.matches.map((entry) => entry.name), ["write_agent"]);
  assertEquals(second.nextCursor, null);
  assertEquals(Object.hasOwn(second.matches[0]!, "parameters"), false);
});

it("browsing metadata never reads parameter schemas or lists provider-hidden tools", () => {
  const candidate = definition("get_agent", "Read an agent");
  const accessorSchema = definition("load_agent", "Load an agent");
  let schemaReads = 0;
  Object.defineProperty(accessorSchema, "parameters", {
    get() {
      schemaReads++;
      throw new Error("must not inspect schemas");
    },
  });
  const hidden = hiddenDefinition("native_hidden", "Provider-owned hidden tool");
  const result = listToolExposure({ authorized: [candidate, accessorSchema, hidden] });
  // query cannot load a tool whose schema is an accessor, so inventory must not list it.
  assertEquals(result.matches.map((entry) => entry.name), ["get_agent"]);
  assertEquals(schemaReads, 0);
  assertEquals(
    searchToolExposure({
      query: "load_agent",
      authorized: [accessorSchema],
      state: createToolExposureState(),
    }).matches,
    [],
  );
});

it("bounds inventory descriptions and rejects invalid pagination", () => {
  const authorized = [definition("get_agent", "x".repeat(1000))];
  const result = listToolExposure({ authorized });
  assertEquals(result.matches[0]?.description, "x".repeat(240) + "...");
  const astral = listToolExposure({
    authorized: [definition("get_agent", "x".repeat(239) + "\u{1F600}" + "x".repeat(10))],
  });
  assertEquals(astral.matches[0]?.description, "x".repeat(239) + "...");
  for (const limit of [0, 21, 1.5, Infinity]) {
    assertThrows(() => listToolExposure({ authorized, limit }));
  }
  for (const cursor of ["", "-1", "1.5", "1e1", "2", "99999999999"]) {
    assertThrows(() => listToolExposure({ authorized, cursor }));
  }
});

function platform(domain: string, resource: string) {
  return { version: 1 as const, type: "platform" as const, domain, resource };
}

function definition(
  name: string,
  description: string,
  parameterDescription = `${name} unique parameter`,
): ToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties: {
        value: { type: "string", description: parameterDescription },
      },
    },
  };
}

function hiddenDefinition(
  name: string,
  description: string,
  parameterDescription = `${name} unique parameter`,
): ToolDefinition {
  return inheritRuntimeProviderSchemaHiddenTool(
    markRuntimeProviderSchemaHiddenTool(tool({
      id: name,
      description,
      inputSchema: { type: "object", properties: {} },
      execute: () => ({}),
    })),
    definition(name, description, parameterDescription),
  );
}

const catalog = [
  definition("get_release", "Read the current deployment release", "current release identifier"),
  definition("create_release", "Publish a deployment release", "release label to publish"),
  definition("archive_release", "Archive an old deployment", "release label to archive"),
  definition("form_input", "Ask the user for structured input"),
  definition("load_skill", "Load a configured skill"),
];

it("does not activate an unrelated tool from one generic field in a resource title", () => {
  const state = createToolExposureState();
  const result = searchToolExposure({
    query: "Lifecycle Audit Helper",
    authorized: [
      definition("finalize", "Finalize a run", "Lifecycle status for the target record"),
      definition("get_audit", "Read an audit record"),
      definition("list_audits", "List audit records"),
      definition("create_audit", "Create an audit record"),
    ],
    state,
  });
  assertEquals(result.miss, true);
  assertEquals(result.matches, []);
  assertEquals([...state.loadedToolNames], []);
});

it("keeps a longer capability phrase that matches the resource and operation detail", () => {
  const state = createToolExposureState();
  const result = searchToolExposure({
    query: "retrieve saved agent",
    authorized: [
      definition("get_agent", "Read a saved project agent"),
      definition("finalize", "Save run output"),
      definition("get_log", "Read a saved log"),
      definition("get_file", "Read a saved file"),
    ],
    state,
  });
  assertEquals(result.matches.map((match) => match.name), ["get_agent"]);
  assertEquals(result.loadedCount, 1);
});

it("searches private catalog entries without invoking their iterator", () => {
  const authorized = [definition("lookup", "synthetic private search")];
  let reads = 0;
  Object.defineProperty(authorized, Symbol.iterator, {
    get() {
      reads++;
      return Array.prototype[Symbol.iterator];
    },
  });
  const result = searchToolExposure({
    query: "synthetic private search",
    authorized,
    state: createToolExposureState(),
  });
  assertEquals(result.matches[0]?.name, "lookup");
  assertEquals(reads, 0);
});

it("copies authorized tools without a mutable array iterator", () => {
  const allowed = [definition("allowed", "Allowed tool")];
  const denied = definition("denied", "Denied tool");
  const originalIterator = Array.prototype[Symbol.iterator];
  let plan!: ReturnType<typeof createToolExposurePlan>;
  try {
    Array.prototype[Symbol.iterator] = function* (): ArrayIterator<unknown> {
      yield* Reflect.apply(originalIterator, this, []);
      if (this === allowed) yield denied;
      return undefined;
    };
    plan = createToolExposurePlan({
      authorized: allowed,
      mode: "eager",
      state: createToolExposureState(),
    });
  } finally {
    Array.prototype[Symbol.iterator] = originalIterator;
  }

  assertEquals(plan.authorized.map((tool) => tool.name), ["allowed"]);
});

function withPollutedDescriptorPrototypeValue<T>(value: unknown, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(Object.prototype, "value");
  Object.defineProperty(Object.prototype, "value", {
    configurable: true,
    value,
  });
  try {
    return fn();
  } finally {
    if (original) {
      Object.defineProperty(Object.prototype, "value", original);
    } else {
      delete (Object.prototype as Record<string, unknown>).value;
    }
  }
}

it("tool exposure plans eager and deferred visibility deterministically", () => {
  const eager = createToolExposurePlan({
    authorized: catalog,
    mode: "eager",
    state: createToolExposureState(),
  });
  assertEquals(eager.visible.map((tool) => tool.name), catalog.map((tool) => tool.name));
  assertEquals(eager.deferred, []);

  const deferred = createToolExposurePlan({
    authorized: catalog,
    mode: "deferred",
    state: createToolExposureState(),
  });
  assertEquals(
    deferred.visible.map((tool) => tool.name),
    ["load_skill", TOOL_SEARCH_TOOL_NAME],
  );
  assertEquals(
    deferred.deferred.map((tool) => tool.name),
    ["archive_release", "create_release", "form_input", "get_release"],
  );
});

it("keeps hidden provider-schema aliases authorized but out of model exposure", () => {
  const state = createToolExposureState(["load_skill"]);
  const hiddenLegacyLoader = hiddenDefinition("load_skill", "Hidden legacy loader");
  const canonicalLoader = definition("veryfront__load_skill", "Canonical loader");
  const deferredProjectTool = definition("project_loader", "Project loader");
  const plan = createToolExposurePlan({
    authorized: [hiddenLegacyLoader, canonicalLoader, deferredProjectTool],
    bootstrapToolNames: new Set(["veryfront__load_skill"]),
    mode: "deferred",
    state,
  });

  assertEquals(plan.authorized.map((entry) => entry.name), [
    "load_skill",
    "veryfront__load_skill",
    "project_loader",
  ]);
  assertEquals(plan.visible.map((entry) => entry.name), [
    "veryfront__load_skill",
    TOOL_SEARCH_TOOL_NAME,
  ]);
  assertEquals(plan.deferred.map((entry) => entry.name), ["project_loader"]);
  assertEquals(
    searchToolExposure({
      query: "legacy loader",
      available: plan.visible,
      authorized: plan.deferred,
      state,
    }).matches,
    [],
  );
  assertEquals(createToolExposureCheckpoint(plan.authorized, state).loadedToolNames, []);
  assertEquals(
    [
      ...restoreToolExposureState({ version: 2, loadedToolNames: ["load_skill"] }, plan.authorized)
        .loadedToolNames,
    ],
    [],
  );
});

it("default bootstrap keeps the visible legacy loader when the canonical schema is hidden", () => {
  const plan = createToolExposurePlan({
    authorized: [
      hiddenDefinition("veryfront__load_skill", "Hidden canonical loader"),
      definition("load_skill", "Legacy loader"),
      definition("project_loader", "Project loader"),
    ],
    mode: "deferred",
    state: createToolExposureState(),
  });

  assertEquals(plan.visible.map((entry) => entry.name), ["load_skill", TOOL_SEARCH_TOOL_NAME]);
  assertEquals(plan.deferred.map((entry) => entry.name), ["project_loader"]);
});

it("deferred exposure keeps form_input searchable and omits search for load_skill alone", () => {
  const deferred = createToolExposurePlan({
    authorized: [
      definition("form_input", "Ask the user for structured input"),
      definition("load_skill", "Load a configured skill"),
    ],
    mode: "deferred",
    state: createToolExposureState(),
  });

  assertEquals(
    deferred.visible.map((tool) => tool.name),
    ["load_skill", TOOL_SEARCH_TOOL_NAME],
  );
  assertEquals(deferred.deferred.map((tool) => tool.name), ["form_input"]);

  const loadSkillOnly = createToolExposurePlan({
    authorized: [definition("load_skill", "Load a configured skill")],
    mode: "deferred",
    state: createToolExposureState(),
  });
  assertEquals(loadSkillOnly.visible.map((tool) => tool.name), ["load_skill"]);
  assertEquals(loadSkillOnly.deferred, []);
});

it("deferred exposure keeps injected veryfront__tool_search in visible ASCII order", () => {
  const deferred = createToolExposurePlan({
    authorized: [
      definition("z_bootstrap", "Always visible"),
      definition("a_deferred", "Searchable later"),
    ],
    bootstrapToolNames: new Set(["z_bootstrap"]),
    mode: "deferred",
    state: createToolExposureState(),
  });

  assertEquals(
    deferred.visible.map((tool) => tool.name),
    [TOOL_SEARCH_TOOL_NAME, "z_bootstrap"],
  );
});

it("an exact local tool name loads only that tool, retaining aliases and related readers for discovery", () => {
  const authorized = [
    definition("list_skills", "List project skills"),
    definition("veryfront__list_skills", "List project skills"),
    definition("get_skill", "Read a skill from the list_skills inventory"),
    definition("read_skill_source", "Read source for list_skills entries"),
  ];
  const state = createToolExposureState();
  const first = searchToolExposure({ query: "  LIST_SKILLS  ", authorized, state });
  assertEquals(first.matches.map((match) => match.name), ["list_skills"]);
  assertEquals([...state.loadedToolNames], ["list_skills"]);
  const plan = createToolExposurePlan({ authorized, state, mode: "deferred" });
  const repeated = searchToolExposure({
    query: "list_skills",
    authorized: plan.deferred,
    available: plan.visible,
    state,
  });
  assertEquals(repeated.matches.map((match) => match.name), ["list_skills"]);
  assertEquals(repeated.loadedCount, 0);
  assertEquals([...state.loadedToolNames], ["list_skills"]);
  const broad = searchToolExposure({
    query: "list skills",
    authorized,
    state: createToolExposureState(),
  });
  assert(broad.resultCount > 1);
});

it("tool search ranks exact name, description, and parameter matches", () => {
  const state = createToolExposureState();
  const exact = searchToolExposure({ query: "get_release", authorized: catalog, state });
  assertEquals(exact.matches[0]?.name, "get_release");

  const description = searchToolExposure({
    query: "deployment",
    authorized: catalog,
    state: createToolExposureState(),
  });
  assertEquals(
    description.matches.map((match) => match.name),
    ["archive_release", "create_release", "get_release"],
  );

  const parameter = searchToolExposure({
    query: "identifier",
    authorized: catalog,
    state: createToolExposureState(),
  });
  assertEquals(parameter.matches[0]?.name, "get_release");
});

it("tool search reports a capability-matched visible tool without loading deferred schemas", () => {
  const state = createToolExposureState();
  const result = searchToolExposure({
    query: "structured input",
    authorized: [definition("create_form", "Create a reusable form")],
    available: [definition("form_input", "Collect structured input")],
    state,
  });

  assertEquals(result, {
    matches: [{
      name: "form_input",
      description: "Collect structured input",
      status: "available",
    }],
    resultCount: 1,
    loadedCount: 0,
    miss: false,
  });
  assertEquals([...state.loadedToolNames], []);
});

it("a broad capability query loads deferred tools despite equally matching visible readers", () => {
  const names = ["create_agent", "create_agent_avatar", "delete_agent", "get_agent"];
  const authorized = [
    ...names.map((name) => definition(name, "Manage project agents")),
    ...names.map((name) => definition(`veryfront__${name}`, "Manage project agents")),
    definition("get_agent_run", "Read a project agent run"),
  ];
  const state = createToolExposureState();
  const result = searchToolExposure({
    query: "agent",
    available: [
      definition("list_agent_tool_references", "Find attachable agent tools"),
      definition("veryfront__list_agent_tool_references", "Find attachable agent tools"),
      definition("load_skill", "Load agent task instructions"),
    ],
    authorized,
    state,
  });

  for (const name of names) {
    assert(result.matches.some((match) => match.name === name && match.status === "loaded"));
    assert(state.loadedToolNames.has(name));
  }
  // TOOL_SEARCH_RESULT_LIMIT caps the nine authorized matches at five results.
  assertEquals(result.loadedCount, 5);
  assertEquals(result.matches.length, 5);
});

it("an exact visible reader match does not load weaker deferred capabilities", () => {
  const state = createToolExposureState();
  const result = searchToolExposure({
    query: "list_agent_tool_references",
    available: [definition("list_agent_tool_references", "Find attachable agent tools")],
    authorized: [
      definition("create_agent", "Use list_agent_tool_references before creating agents"),
    ],
    state,
  });
  assertEquals(result.matches.map((match) => match.name), ["list_agent_tool_references"]);
  assertEquals(result.loadedCount, 0);
  assertEquals([...state.loadedToolNames], []);
});

it("tool search loads a deferred exact-name match ahead of a visible capability match", () => {
  const state = createToolExposureState();
  const result = searchToolExposure({
    query: "release",
    authorized: [definition("release", "Publish the release")],
    available: [definition("get_status", "Read release status")],
    state,
  });

  assertEquals(result.matches, [{
    name: "release",
    description: "Publish the release",
    status: "loaded",
  }]);
  assertEquals([...state.loadedToolNames], ["release"]);
});

it("capability phrase search orders all four match ranks before name tie-breaking", () => {
  const rankedCatalog = [
    definition("a_parameter", "Other capability", "Release info value"),
    definition("z_description", "Release info information"),
    definition("release_info_notes", "Other capability"),
    definition("release_info", "Other capability"),
  ];

  assertEquals(
    searchToolExposure({
      query: "release info",
      authorized: rankedCatalog,
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["release_info", "release_info_notes", "z_description", "a_parameter"],
  );
});

it("ranks the complete namespaced action ahead of deferred extensions in both search modes", () => {
  const actions = {
    get_agent: "get_agent_capabilities",
    get_run: "get_run_event",
    get_file: "get_file_chunk",
  };
  for (const [action, extension] of Object.entries(actions)) {
    const core = definition(`veryfront__${action}`, "Core reader");
    const related = definition(`veryfront__${extension}`, "Related reader");
    const query = action.replace("_", " ");
    for (const authorized of [[related], [related, core]]) {
      const input = { query, authorized, available: [core] };
      const state = createToolExposureState();
      const first = searchToolExposureMetadata(input).matches[0];
      assertEquals(first?.name, core.name);
      assertEquals(first?.status, "available");
      assertEquals(searchToolExposure({ ...input, state }).matches.map((m) => m.name), [core.name]);
      assertEquals(state.loadedToolNames.size, 0);
    }
  }
});

it("ranks action suffixes and prefixes before incidental name matches across apps", () => {
  const authorized = [
    definition("alpha__bulk_send_message", "Batch"),
    definition("beta__send_message_later", "Schedule"),
    definition("zeta__send_message", "Send now"),
  ];
  assertEquals(searchCatalog(authorized, "send message"), [
    "zeta__send_message",
    "beta__send_message_later",
    "alpha__bulk_send_message",
  ]);
  assertEquals(searchCatalog(authorized, "alpha__send_message"), []);
});

it("keeps a parameter phrase from hiding a tool that names the requested capability", () => {
  const authorized = [
    definition("archive", "Archive an export", "Example label: list members"),
    definition("veryfront__list_project_members", "Read the project roster"),
  ];
  const query = "list members";
  const expected = ["veryfront__list_project_members", "archive"];
  assertEquals(searchCatalog(authorized, query), expected);
  assertEquals(
    searchToolExposureMetadata({ query, authorized }).matches.map((m) => m.name),
    expected,
  );
});

it("loads a matching capability even when a visible tool mentions the phrase in a parameter", () => {
  const state = createToolExposureState();
  const result = searchToolExposure({
    query: "list members",
    available: [definition("archive", "Archive an export", "Example label: list members")],
    authorized: [definition("veryfront__list_project_members", "Read the project roster")],
    state,
  });
  assertEquals(result.loadedCount, 1);
  assertEquals([...state.loadedToolNames], ["veryfront__list_project_members"]);
});

it("ranks focused descriptions above verbose matches and rewards repeated query terms", () => {
  const authorized = [
    definition("a_reader", "Find messages for a team in a mailbox with optional filters by label"),
    definition("b_reader", "Find messages by mailbox"),
    definition("z_reader", "Mailbox messages by mailbox"),
  ];
  assertEquals(searchCatalog(authorized, "messages mailbox"), ["z_reader", "b_reader", "a_reader"]);
});

for (
  const [query, visible, deferred] of [
    [
      "calendar event create",
      definition("veryfront__create_event", "Make an entry in calendar"),
      definition("gcal__create_event_with_guests", "Make an entry in calendar with guests"),
    ],
    [
      "messages mailbox",
      definition("a_reader", "Find messages by mailbox"),
      definition("z_reader", "Find messages in any mailbox with filters"),
    ],
    [
      "send message",
      definition("veryfront__send_message_draft", "Prepare a draft"),
      definition("slack__bulk_send_message", "Send in bulk"),
    ],
    [
      "search",
      definition("veryfront__search_docs", "Find documentation"),
      definition("gmail__email_search", "Find email"),
    ],
  ] as const
) {
  it(`keeps an equally relevant deferred action loadable for "${query}"`, () => {
    const input = { query, available: [visible], authorized: [deferred] };
    const state = createToolExposureState();
    assertEquals(searchToolExposureMetadata(input).matches.map((m) => m.name), [
      visible.name,
      deferred.name,
    ]);
    assertEquals(searchToolExposure({ ...input, state }).loadedCount, 1);
    assertEquals([...state.loadedToolNames], [deferred.name]);
  });
}

it("keeps a long capability description ahead of an incidental parameter match", () => {
  const authorized = [
    definition("archive", "Save", "Mailbox label"),
    definition("reader", "Read a mailbox " + "with optional filters ".repeat(12)),
    definition("draft", "Write"),
    definition("sender", "Send"),
    definition("deleter", "Delete"),
  ];
  const query = "mailbox quota";
  assertEquals(searchCatalog(authorized, query), ["reader", "archive"]);
  assertEquals(searchToolExposureMetadata({ query, authorized }).matches[0]?.name, "reader");
  const result = searchToolExposure({
    query,
    authorized,
    available: [authorized[1]!],
    state: createToolExposureState(),
  });
  assertEquals(result.matches.map((m) => m.name), ["reader"]);
  assertEquals(result.loadedCount, 0);
});

it("tool search normalizes ASCII case and underscores as spaces", () => {
  assertEquals(
    searchToolExposure({
      query: "GET RELEASE",
      authorized: [definition("get_release", "Read a deployment")],
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["get_release"],
  );
});

it("tool search scores fallback terms by selectivity after a phrase miss", () => {
  const fileCatalog = [
    definition("create_file", "Create a project file"),
    definition("update_file", "Update a project file"),
    definition("sandbox_write_file", "Write only inside the sandbox filesystem"),
  ];

  // `file` matches every candidate and therefore says nothing about which one the
  // caller meant; `create` and `update` each match exactly one. `sandbox_write_file`
  // matches no term but `file`, so returning it would be filler, not a result.
  assertEquals(
    searchToolExposure({
      query: "create_file update_file project file",
      authorized: fileCatalog,
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["create_file", "update_file"],
  );
});

it("tool search misses when a common verb is the only match in a realistic catalog", () => {
  const realisticCatalog = [
    ...Array.from(
      { length: 30 },
      (_, index) =>
        definition(
          `list_catalog_${String(index).padStart(3, "0")}`,
          `List catalog item ${String(index).padStart(3, "0")}`,
        ),
    ),
    ...Array.from(
      { length: 100 },
      (_, index) =>
        definition(
          `catalog_tool_${String(index + 30).padStart(3, "0")}`,
          "Catalog tool",
        ),
    ),
  ];

  assertEquals(
    searchToolExposure({
      query: "list emails",
      authorized: realisticCatalog,
      state: createToolExposureState(),
    }),
    {
      matches: [],
      resultCount: 0,
      loadedCount: 0,
      miss: true,
    },
  );
});

const chatCatalog = [
  definition("list_project_members", "List the people who can use a project"),
  definition("list_account_members", "List the people in this account"),
  definition("list_account_invitations", "List pending invitations to the account"),
  definition("invite_account_member", "Invite a person to the account"),
  definition("get_project", "Read a project"),
  definition("list_projects", "List the projects in the account"),
  definition("list_files", "List the files in a project"),
  definition("get_file", "Read one file in a project"),
  definition("list_agents", "List the agents a project defines"),
  definition("get_agent", "Read one agent in a project"),
  definition("list_runs", "List the runs of a project agent"),
  definition("get_run", "Read one agent run"),
  definition("create_project", "Create a project in the account"),
  definition("studio_navigate", "Navigate the studio to a page"),
];

// The same chat catalog with one account's connected apps, so the catalog is
// larger than the selective-term minimum and the share governs again.
const connectedCatalog = [
  ...chatCatalog,
  definition("gmail__list_messages", "List Gmail messages"),
  definition("gmail__get_message", "Read one Gmail message"),
  definition("gmail__send_message", "Send a Gmail message"),
  definition("sheets__list_spreadsheets", "List the spreadsheets in a drive"),
  definition("sheets__get_values", "Read values from a spreadsheet range"),
  definition("sheets__update_values", "Write values to a spreadsheet range"),
  definition("sheets__list_macros", "List spreadsheet macros"),
  definition("slack__list_channels", "List Slack channels"),
  definition("slack__post_message", "Post a Slack message"),
  definition("drive__list_files", "List the files in a drive folder"),
];

function searchCatalog(authorized: readonly ToolDefinition[], query: string): string[] {
  return searchToolExposure({
    query,
    authorized: authorized as ToolDefinition[],
    state: createToolExposureState(),
  }).matches.map((match) => match.name);
}

function chatSearch(query: string): string[] {
  return searchCatalog(chatCatalog, query);
}

function connectedSearch(query: string): string[] {
  return searchCatalog(connectedCatalog, query);
}

it("a question whose other words match nothing still finds the one tool that answers it", () => {
  // `has` and `access` match no candidate, so they say nothing about how selective
  // `who` is. Averaging them in put the floor below the only description that
  // answers the question and reported the certain match as a miss.
  assertEquals(chatSearch("who has access"), ["list_project_members"]);
  assertEquals(chatSearch("what agents are defined"), ["list_agents"]);
});

it("function words alone do not admit an unrelated tool", () => {
  // `studio_navigate` ("Navigate the studio to a page") matches `to` and `the`
  // and nothing else about inviting anyone.
  const matches = chatSearch("invite someone to the account");
  assertEquals(matches.includes("studio_navigate"), false);
  assertEquals(matches[0], "invite_account_member");
});

it("a common verb beside one specific noun returns the specific tool, not its siblings", () => {
  // `list` names seven of these tools, so it does not choose between them;
  // `projects` names one and does.
  assertEquals(chatSearch("see the list of projects"), ["list_projects"]);
  // `file` names the two file tools, which is the whole file capability, and the
  // one that also matches `read` ranks first.
  assertEquals(chatSearch("read a file"), ["get_file", "list_files"]);
});

it("function words cannot cover a capability the catalog does not carry", () => {
  // `weather` and `email` match nothing, so the query is left with `the`, `a`, `is`
  // and `to`, which match most of the catalog. Counting those as the full coverage
  // the one content word asked for returned five unrelated tools for "the weather".
  assertEquals(chatSearch("the weather"), []);
  assertEquals(chatSearch("what is the weather"), []);
  assertEquals(chatSearch("how to email"), []);
  assertEquals(connectedSearch("what is the weather"), []);
  assertEquals(connectedSearch("how to email"), []);
});

it("a noun shared by a sibling pair stays selective in a small catalog", () => {
  // An eighth of fourteen tools is under two, so only a term matching exactly one
  // tool was selective. `members` names two and `file` two, and one unmatched verb
  // then defeated coverage, so every one of these queries missed.
  assertEquals(chatSearch("manage project members"), [
    "list_project_members",
    "list_account_members",
  ]);
  assertEquals(chatSearch("find project members"), [
    "list_project_members",
    "list_account_members",
  ]);
  assertEquals(chatSearch("open the file"), ["list_files", "get_file"]);
  assertEquals(connectedSearch("manage project members"), [
    "list_project_members",
    "list_account_members",
  ]);
  // The counterweights hold at both sizes: a common verb beside a capability the
  // catalog does not carry is still a miss, and a named one still resolves.
  assertEquals(chatSearch("list emails"), []);
  assertEquals(connectedSearch("list emails"), []);
  assertEquals(connectedSearch("list spreadsheet macros"), ["sheets__list_macros"]);
});

it("a pair is not selective in a catalog a pair is most of", () => {
  // Admitting a sibling pair however small the catalog is made `loader` selective
  // over three tools, where two hits leave one tool out and so discriminate
  // nothing: "legacy loader" came back with the one unrelated project tool. A
  // selective term has to leave at least as many candidates out as it admits.
  const tinyCatalog = [
    definition("project_loader", "Project loader"),
    definition("skill_loader", "Canonical loader"),
    definition("get_release", "Read one release"),
  ];
  assertEquals(searchCatalog(tinyCatalog, "legacy loader"), []);
  // Both content words matched is still full coverage, and still resolves.
  assertEquals(searchCatalog(tinyCatalog, "project loader"), ["project_loader"]);
  // The pair governs again as soon as it is a minority of the catalog.
  assertEquals(searchCatalog([...tinyCatalog, ...chatCatalog], "legacy loader"), [
    "project_loader",
    "skill_loader",
  ]);
});

it("an inflected word finds the tool named by its stem", () => {
  // Substring matching cannot see `invite` in "invited" or `navigate` in
  // "navigating", so a model asking in ordinary English missed both tools.
  assertEquals(chatSearch("who was invited").sort(), [
    "invite_account_member",
    "list_account_invitations",
  ]);
  assertEquals(chatSearch("navigating"), ["studio_navigate"]);
  // `update_values` names the action the model asked for, so it outranks the
  // sibling that only shares `spreadsheet` and `values`.
  assertEquals(connectedSearch("updating spreadsheet values")[0], "sheets__update_values");
});

it("an -ied or -ies word finds its -y verb, and a short -y stem keeps its y", () => {
  const verbCatalog = [
    definition("send_reply", "Send a reply to a message"),
    definition("replace_text", "Replace text in a file"),
    definition("copy_file", "Copy a file"),
    definition("apply_patch", "Apply a patch"),
    definition("notify_user", "Notify a user"),
    definition("get_policy", "Read one access policy"),
  ];
  // Stripping only `ed` left `repli`, `copi` and `appli`, which prefix nothing.
  assertEquals(searchCatalog(verbCatalog, "replied"), ["send_reply"]);
  assertEquals(searchCatalog(verbCatalog, "copies"), ["copy_file"]);
  assertEquals(searchCatalog(verbCatalog, "applied"), ["apply_patch"]);
  assertEquals(searchCatalog(verbCatalog, "notified"), ["notify_user"]);
  // `repl` would also start `replace`; `reply` keeps its y and does not.
  assertEquals(searchCatalog(verbCatalog, "replies"), ["send_reply"]);
  assertEquals(searchCatalog(verbCatalog, "replying"), ["send_reply"]);
  // A long -y stem drops it, so `policies` still reaches `policy`.
  assertEquals(searchCatalog(verbCatalog, "policies"), ["get_policy"]);
});

it("a double consonant of the base word stays in the stem", () => {
  const keyCatalog = [
    definition("press_key", "Press a key"),
    definition("create_presentation", "Create a presentation"),
    definition("get_release", "Read one release"),
  ];
  // Undoubling `press` to `pres` also started `presentation`.
  assertEquals(searchCatalog(keyCatalog, "pressing"), ["press_key"]);
  assertEquals(searchCatalog(keyCatalog.slice(1), "pressing"), []);
});

it("a stem matches the start of a word, never its middle or a short stem", () => {
  const reportCatalog = [
    definition("export_report", "Export a report"),
    definition("get_user", "Read one user"),
    definition("get_release", "Read one release"),
    definition("get_transport", "Read one transport schedule from Łódźport"),
  ];
  // `port` is the stem of "ported" but sits inside `export` and `report`, and a
  // non-ASCII letter such as the `ź` of `Łódźport` is part of the word too.
  assertEquals(searchCatalog(reportCatalog, "ported"), []);
  // `us` is too short a stem to mean `user`.
  assertEquals(searchCatalog(reportCatalog, "used"), []);
  // The counterweights from term scoring hold with stems too.
  assertEquals(chatSearch("list emails"), []);
  assertEquals(connectedSearch("how to email"), []);
  assertEquals(connectedSearch("the weather"), []);
});

it("veryfront__tool_search parameters are authored without root combinators", () => {
  // OpenAI rejects root combinators; the definition itself must not rely on a
  // provider sanitizer to remove them.
  const parameters = createToolSearchDefinition().parameters as Record<string, unknown>;
  assertEquals(parameters.type, "object");
  for (const key of ["oneOf", "anyOf", "allOf", "not", "enum"]) {
    assertEquals(Object.hasOwn(parameters, key), false, `root ${key}`);
  }
});

it("veryfront__tool_search parameters have no root combinator for any provider profile", () => {
  const parameters = createToolSearchDefinition().parameters as Record<string, unknown>;
  for (
    const model of [
      "openai/gpt-5",
      "moonshot/kimi-k2",
      "anthropic/claude-sonnet-4",
      "google/gemini-2.5-pro",
    ]
  ) {
    const sanitized = sanitizeProviderToolSchema(parameters, { model }) as Record<string, unknown>;
    for (const key of ["oneOf", "anyOf", "allOf", "not", "enum"]) {
      assertEquals(Object.hasOwn(sanitized, key), false, `${model} root ${key}`);
    }
    assertEquals(sanitized.type, "object");
  }
});

it("veryfront__tool_search tells the model to search before declaring a requested tool unavailable", () => {
  const search = createToolSearchDefinition();
  const properties = (search.parameters as {
    properties?: Record<string, { description?: string; maxLength?: number }>;
  }).properties!;

  assert(search.description.includes("before declaring a requested tool unavailable"));
  assert(search.description.includes("exactly one of"));
  assert(search.description.length <= 400);
  assertEquals(Object.keys(properties).sort(), [
    "cursor",
    "domain",
    "inventory",
    "limit",
    "names",
    "query",
    "resource",
    "schema",
    "search",
  ]);
  assertEquals(properties.query?.maxLength, undefined);
  // The model must know when several exact names beat one query per tool.
  assert(search.description.includes("names"));
  assert(properties.names?.description?.includes("two or more exact tool names"));
});

it("veryfront__tool_search parameters are flat top-level scalars or string lists", () => {
  // Nested mode objects such as {"search":{"query":"..."}} led Claude models
  // to stream invalid JSON under fine-grained tool streaming.
  const parameters = createToolSearchDefinition().parameters as {
    properties: Record<string, Record<string, unknown>>;
  };
  for (const [name, property] of Object.entries(parameters.properties)) {
    const isStringList = property.type === "array";
    assert(
      property.type === "string" || property.type === "integer" || isStringList,
      `${name} must be a scalar or string list, received ${String(property.type)}`,
    );
    if (isStringList) assertEquals(property.items, { type: "string", minLength: 1 }, name);
    for (const nested of ["properties", "oneOf", "anyOf", "allOf"]) {
      assertEquals(Object.hasOwn(property, nested), false, `${name}.${nested}`);
    }
    if (!isStringList) assertEquals(Object.hasOwn(property, "items"), false, `${name}.items`);
  }
  assertEquals(parameters.properties.inventory?.enum, ["all", "platform"]);
  assertEquals(parameters.properties.names?.maxItems, 5);
});

it("veryfront__tool_search raw parameter schema declares no root combinator", () => {
  const parameters = createToolSearchDefinition().parameters as Record<string, unknown>;
  assertEquals(parameters.type, "object");
  for (const key of ["oneOf", "anyOf", "allOf", "not", "if", "then", "else"]) {
    assertEquals(Object.hasOwn(parameters, key), false, `root ${key}`);
  }
});

it("metadata search ranks tools without loading schemas", () => {
  const state = createToolExposureState();
  const authorized = [
    definition("create_agent", "Create an agent"),
    definition("list_files", "List project files"),
  ];
  const result = searchToolExposureMetadata({
    query: "create agent",
    authorized,
    available: [definition("get_agent", "Read an agent")],
  });
  assertEquals(result.matches.map((match) => [match.name, match.status]), [[
    "create_agent",
    "deferred",
  ]]);
  assertEquals(result.loadedCount, 0);
  assertEquals(state.loadedToolNames.size, 0);
  assertEquals(Object.hasOwn(result.matches[0]!, "parameters"), false);
});

it("reads one exact input contract and reports an undeclared output without matching by substring", () => {
  const authorized = [definition("get_agent", "Read an agent")];
  const contract = readToolExposureContract({ name: "get_agent", authorized });
  assertEquals(contract?.name, "get_agent");
  assertEquals(
    (contract?.inputSchema as { properties?: Record<string, unknown> }).properties?.value,
    { type: "string", description: "get_agent unique parameter" },
  );
  assertEquals(contract?.outputSchema, null);
  assertEquals(
    readToolExposureContract({
      name: "get_agent",
      authorized: [{ ...authorized[0]!, outputSchema: undefined }],
    })?.outputSchema,
    null,
  );
  assertEquals(readToolExposureContract({ name: "get", authorized }), undefined);
  assertThrows(() => readToolExposureContract({ name: "", authorized }));
});

it("schema lookup does not read accessors or inspect provider-native entries", () => {
  const accessorSchema = definition("load_agent", "Load an agent");
  let reads = 0;
  Object.defineProperty(accessorSchema, "parameters", {
    get() {
      reads++;
      return {};
    },
  });
  assertEquals(
    readToolExposureContract({ name: "load_agent", authorized: [accessorSchema] }),
    undefined,
  );
  assertEquals(reads, 0);
  const [nativeSearch] = createProviderNativeToolExposureDefinitions({
    provider: "anthropic",
    toolNames: ["web_search"],
  });
  assert(nativeSearch);
  assertThrows(
    () => readToolExposureContract({ name: "web_search", authorized: [nativeSearch] }),
    Error,
    "use query",
  );
  assertEquals(
    readToolExposureContract({
      name: "native_hidden",
      authorized: [hiddenDefinition("native_hidden", "Hidden")],
    }),
    undefined,
  );
});

it("filters inventory by discovery domain and resource before pagination", () => {
  const authorized = [
    { ...definition("list_agents", "List agents"), discovery: platform("agents", "Agents") },
    { ...definition("get_agent", "Read an agent"), discovery: platform("agents", "Agents") },
    { ...definition("list_files", "List files"), discovery: platform("files", "Files") },
    definition("plain_tool", "No metadata"),
  ];
  const first = listToolExposure({ authorized, domain: "agents", limit: 1 });
  assertEquals(first.matches.map((entry) => entry.name), ["get_agent"]);
  assertEquals(first.matches[0]!.discovery, platform("agents", "Agents"));
  assertEquals(first.nextPageInput, {
    inventory: "all",
    cursor: "1",
    limit: 1,
    domain: "agents",
  });
  const { inventory: scope, ...nextPage } = first.nextPageInput!;
  const second = listToolExposure({ authorized, scope, ...nextPage });
  assertEquals(second.matches.map((entry) => entry.name), ["list_agents"]);
  assertEquals(second.nextPageInput, null);
  assertEquals(
    listToolExposure({ authorized, resource: "Files" }).matches.map((entry) => entry.name),
    ["list_files"],
  );
});

it("filters and pages inventory past the ranked search candidate limit", () => {
  const authorized = Array.from(
    { length: 4_100 },
    (_, index) => definition(`tool_${String(index).padStart(4, "0")}`, "Bulk tool"),
  );
  authorized.push({ ...definition("zz_late", "Late tool"), discovery: platform("late", "Late") });
  const filtered = listToolExposure({ authorized, domain: "late" });
  assertEquals(filtered.invalidFilter, undefined);
  assertEquals(filtered.matches.map((entry) => entry.name), ["zz_late"]);
  const last = listToolExposure({ authorized, cursor: "4100", limit: 5 });
  assertEquals(last.matches.map((entry) => entry.name), ["zz_late"]);
});

it("reports advertised values for an unknown inventory filter", () => {
  const authorized = [
    { ...definition("list_agents", "List agents"), discovery: platform("agents", "Agents") },
    { ...definition("list_files", "List files"), discovery: platform("files", "Files") },
  ];
  const result = listToolExposure({ authorized, domain: "missing", scope: "all", limit: 5 });
  assertEquals(result.miss, true);
  assertEquals(result.invalidFilter, {
    field: "domain",
    allowedValues: ["agents", "files"],
    truncated: false,
  });
  assertEquals(result.restartInput, { inventory: "all", limit: 5 });
  assertEquals(
    listToolExposure({ authorized, domain: "missing", scope: "platform", limit: 5 }).restartInput,
    { inventory: "platform", limit: 5 },
  );
  const resource = listToolExposure({ authorized, domain: "agents", resource: "Files" });
  assertEquals(resource.invalidFilter?.field, "resource");
  assertEquals(resource.invalidFilter?.allowedValues, ["Agents"]);
  for (const filter of ["", "x".repeat(129)]) {
    assertThrows(() => listToolExposure({ authorized, domain: filter }));
    assertThrows(() => listToolExposure({ authorized, resource: filter }));
  }
  assertThrows(() => listToolExposure({ authorized, scope: "project" as unknown as "all" }));
});

it("platform inventory scope lists only trusted platform tools", () => {
  const platformTool = markTrustedPlatformPolicyToolDefinition({
    ...definition("veryfront__list_agents", "List agents"),
    discovery: platform("agents", "Agents"),
  });
  const integrationTool = markTrustedPlatformPolicyToolDefinition({
    ...definition("gmail__send", "Send mail"),
    discovery: { version: 1 as const, type: "integration" as const },
  });
  const projectTool = definition("project_tool", "Project tool");
  const result = listToolExposure({
    authorized: [
      platformTool,
      integrationTool,
      projectTool,
      markTrustedPlatformPolicyToolDefinition(definition("github__search", "Search GitHub")),
      markTrustedPlatformPolicyToolDefinition({
        ...definition("gmail__read", "Read mail"),
        discovery: platform("mail", "Mail"),
      }),
    ],
    scope: "platform",
  });
  assertEquals(result.matches.map((entry) => entry.name), ["veryfront__list_agents"]);
});

it("tool search enforces query limits in UTF-8 bytes", () => {
  const search = (query: string) =>
    searchToolExposure({
      query,
      authorized: [definition("matching_tool", query)],
      state: createToolExposureState(),
    }).matches.map((match) => match.name);

  assertEquals(search("a".repeat(256)), ["matching_tool"]);
  assertEquals(search("a".repeat(257)), []);
  assertEquals(search("💥".repeat(64)), ["matching_tool"]);
  assertEquals(search("💥".repeat(65)), []);
});

it("tool search breaks equal-rank ties by raw ASCII name order", () => {
  const tiedCatalog = [
    definition("alpha", "Shared capability"),
    definition("Zeta", "Shared capability"),
    definition("Beta", "Shared capability"),
  ];

  assertEquals(
    searchToolExposure({
      query: "shared",
      authorized: tiedCatalog,
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["Beta", "Zeta", "alpha"],
  );
});

it("tool search returns a complete miss result for a blank normalized query", () => {
  assertEquals(
    searchToolExposure({
      query: " \t ",
      authorized: catalog,
      state: createToolExposureState(),
    }),
    {
      matches: [],
      resultCount: 0,
      loadedCount: 0,
      miss: true,
    },
  );
});

it("tool search caps stable schema-free results at five", () => {
  const authorized = Array.from(
    { length: 8 },
    (_, index) => definition(`tool_${index}`, "Shared searchable description"),
  );
  const result = searchToolExposure({
    query: "searchable",
    authorized,
    state: createToolExposureState(),
  });

  assertEquals(result.matches.length, 5);
  assertEquals(
    result.matches.map((match) => match.name),
    ["tool_0", "tool_1", "tool_2", "tool_3", "tool_4"],
  );
  const serialized = JSON.stringify(result.matches);
  assert(!serialized.includes("parameters"));
  assert(!serialized.includes("inputSchema"));
  assert(!serialized.includes("outputSchema"));
});

it("tool search treats deeply nested and cyclic parameter schemas as isolated non-matches", () => {
  const deepRoot: Record<string, unknown> = {};
  let cursor = deepRoot;
  for (let index = 0; index < 20_000; index += 1) {
    const child: Record<string, unknown> = {};
    cursor.next = child;
    cursor = child;
  }
  cursor.description = "deep-only capability";
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  cyclic.description = "cyclic-only capability";

  const result = searchToolExposure({
    query: "healthy capability",
    authorized: [
      { name: "deep", description: "Unrelated", parameters: deepRoot },
      { name: "cyclic", description: "Unrelated", parameters: cyclic },
      definition("healthy", "Healthy capability"),
    ],
    state: createToolExposureState(),
  });

  assertEquals(result.matches.map((match) => match.name), ["healthy"]);
});

it("tool search never invokes schema accessors and contains throwing proxy reflection", () => {
  let getterReads = 0;
  const accessorSchema = Object.defineProperty({}, "description", {
    enumerable: true,
    get() {
      getterReads += 1;
      return "accessor capability";
    },
  });
  let proxyReads = 0;
  const proxySchema = new Proxy({}, {
    ownKeys() {
      proxyReads += 1;
      throw new Error("hostile reflection");
    },
  });

  const result = searchToolExposure({
    query: "healthy capability",
    authorized: [
      { name: "accessor", description: "Unrelated", parameters: accessorSchema },
      { name: "proxy", description: "Unrelated", parameters: proxySchema },
      definition("healthy", "Healthy capability"),
    ],
    state: createToolExposureState(),
  });

  assertEquals(result.matches.map((match) => match.name), ["healthy"]);
  assertEquals(getterReads, 0);
  assertEquals(proxyReads, 1);
});

it("tool search rejects accessors and revoked proxies despite inherited descriptor values", () => {
  let toolNameReads = 0;
  let schemaDescriptionReads = 0;
  const accessorTool = {
    description: "Unrelated",
    parameters: {},
  } as ToolDefinition;
  Object.defineProperty(accessorTool, "name", {
    enumerable: true,
    get() {
      toolNameReads += 1;
      return "accessor_tool";
    },
  });
  const accessorSchema = Object.defineProperty({}, "description", {
    enumerable: true,
    get() {
      schemaDescriptionReads += 1;
      return "polluted capability";
    },
  });
  const revokedTool = Proxy.revocable(definition("revoked", "Polluted capability"), {});
  revokedTool.revoke();

  const result = withPollutedDescriptorPrototypeValue(
    "polluted capability",
    () =>
      searchToolExposure({
        query: "polluted capability",
        authorized: [
          accessorTool,
          { name: "schema_accessor", description: "Unrelated", parameters: accessorSchema },
          revokedTool.proxy as ToolDefinition,
        ],
        state: createToolExposureState(),
      }),
  );

  assertEquals(result.matches, []);
  assertEquals(result.miss, true);
  assertEquals(toolNameReads, 0);
  assertEquals(schemaDescriptionReads, 0);
});

it("tool search bounds catalog traversal and returned description bytes", () => {
  const within = Array.from(
    { length: 4_096 },
    (_, index) => definition(index === 4_095 ? "within_limit" : `irrelevant_${index}`, "Other"),
  );
  within.push(definition("beyondcatalog", "Beyond candidate ceiling"));
  assertEquals(
    searchToolExposure({
      query: "within_limit",
      authorized: within,
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["within_limit"],
  );
  assertEquals(
    searchToolExposure({
      query: "beyondcatalog",
      authorized: within,
      state: createToolExposureState(),
    }).miss,
    true,
  );

  const oversizedDescription = "💥".repeat(1_100);
  assertEquals(
    searchToolExposure({
      query: "healthy",
      authorized: [
        definition("oversized", oversizedDescription),
        definition("healthy", "Healthy bounded result"),
      ],
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["healthy"],
  );
});

it("tool search preserves later name matches after exhausting aggregate schema work", () => {
  const wideSchema = (): Record<string, unknown> => ({
    type: "object",
    properties: Object.fromEntries(
      Array.from({ length: 4_000 }, (_, index) => [`field_${index}`, { type: "string" }]),
    ),
  });
  const exhausting = Array.from(
    { length: 20 },
    (_, index) => ({
      name: `wide_${index}`,
      description: "Other",
      parameters: wideSchema(),
    }),
  );

  const result = searchToolExposure({
    query: "healthy_after_budget",
    authorized: [...exhausting, definition("healthy_after_budget", "Healthy")],
    state: createToolExposureState(),
  });

  assertEquals(result.matches.map((match) => match.name), ["healthy_after_budget"]);
});

it("authorized search matches load for the next step", () => {
  const state = createToolExposureState();
  const result = searchToolExposure({ query: "get_release", authorized: catalog, state });
  assertEquals(result.matches, [{
    name: "get_release",
    description: "Read the current deployment release",
    status: "loaded",
  }]);

  const next = createToolExposurePlan({ authorized: catalog, mode: "deferred", state });
  assertEquals(
    next.visible.map((tool) => tool.name),
    ["get_release", "load_skill", TOOL_SEARCH_TOOL_NAME],
  );
});

it("exact names load several tools in one call and name the unknown ones", () => {
  const state = createToolExposureState();
  const result = loadToolExposureNames({
    names: ["get_release", "archive_release", "release", "get_releases"],
    authorized: catalog,
    available: [definition("list_files", "List project files")],
    state,
  });

  // Exact names never fall back to substring or phrase matching.
  assertEquals(result.matches.map((match) => [match.name, match.status]), [
    ["get_release", "loaded"],
    ["archive_release", "loaded"],
  ]);
  assertEquals(result.loadedCount, 2);
  assertEquals(result.notFound, ["release", "get_releases"]);
  assertEquals(result.notLoaded, []);
  assertEquals([...state.loadedToolNames], ["get_release", "archive_release"]);
  assertEquals(
    createToolExposurePlan({ authorized: catalog, mode: "deferred", state }).visible
      .map((tool) => tool.name),
    ["archive_release", "get_release", "load_skill", TOOL_SEARCH_TOOL_NAME],
  );
});

it("exact names report available tools and keep platform aliases and integration ids exact", () => {
  const state = createToolExposureState();
  const result = loadToolExposureNames({
    names: ["read_marker", "veryfront__get_release", "jira__list_projects", "get_release"],
    authorized: [...catalog, ...integrationDiscoveryCatalog()],
    available: [definition("read_marker", "Read the release marker")],
    state,
  });

  assertEquals(result.matches.map((match) => [match.name, match.status]), [
    ["read_marker", "available"],
    ["get_release", "loaded"],
  ]);
  // A missing integration action never loads its catalog reader as a stand-in.
  assertEquals(result.notFound, ["jira__list_projects"]);
  assertEquals(result.loadedCount, 1);
  assertEquals([...state.loadedToolNames], ["get_release"]);
});

it("exact names resolve a bare platform name to its prefixed tool", () => {
  const state = createToolExposureState();
  const result = loadToolExposureNames({
    names: ["ingest_knowledge"],
    authorized: [definition("veryfront__ingest_knowledge", "Ingest a file into knowledge")],
    state,
  });

  assertEquals(result.matches.map((match) => [match.name, match.status]), [
    ["veryfront__ingest_knowledge", "loaded"],
  ]);
  assertEquals(result.notFound, []);
  assertEquals([...state.loadedToolNames], ["veryfront__ingest_knowledge"]);
});

it("exact names keep a bare name on the tool that owns it literally", () => {
  const state = createToolExposureState();
  const result = loadToolExposureNames({
    names: ["ingest_knowledge"],
    authorized: [
      definition("veryfront__ingest_knowledge", "Ingest a file into knowledge"),
      definition("ingest_knowledge", "Project ingest tool"),
    ],
    state,
  });

  assertEquals(result.matches.map((match) => [match.name, match.status]), [
    ["ingest_knowledge", "loaded"],
  ]);
  assertEquals(result.notFound, []);
});

it("exact names load one tool for a bare and prefixed spelling of the same platform tool", () => {
  const state = createToolExposureState();
  const result = loadToolExposureNames({
    names: ["ingest_knowledge", "veryfront__ingest_knowledge"],
    authorized: [definition("veryfront__ingest_knowledge", "Ingest a file into knowledge")],
    state,
  });

  assertEquals(result.matches.map((match) => [match.name, match.status]), [
    ["veryfront__ingest_knowledge", "loaded"],
  ]);
  assertEquals(result.loadedCount, 1);
  assertEquals(result.notFound, []);
  assertEquals([...state.loadedToolNames], ["veryfront__ingest_knowledge"]);
});

it("exact names still report a bare name with no platform tool behind it", () => {
  const state = createToolExposureState();
  const result = loadToolExposureNames({
    names: ["ingest_knowledge", "list_uploads"],
    authorized: [definition("veryfront__list_uploads", "List uploads")],
    state,
  });

  assertEquals(result.matches.map((match) => match.name), ["veryfront__list_uploads"]);
  assertEquals(result.notFound, ["ingest_knowledge"]);
});

it("exact names stay within the loaded-tool limit and report what did not load", () => {
  const state = createToolExposureState();
  const result = loadToolExposureNames({
    names: ["get_release", "create_release", "archive_release"],
    authorized: catalog,
    state,
    maxLoadedTools: 2,
  });

  assertEquals(result.matches.map((match) => match.name), ["get_release", "create_release"]);
  assertEquals(result.notLoaded, ["archive_release"]);
  assertEquals(result.notFound, []);
  assertEquals(state.loadedToolNames.size, 2);
});

it("exact names keep a requested state-loaded tool when loading another at capacity", () => {
  const authorized = [
    definition("old_tool", "Old tool"),
    definition("newer_tool", "Newer tool"),
    definition("new_tool", "New tool"),
  ];
  const state = createToolExposureState(["old_tool", "newer_tool"]);
  const visible = authorized.slice(0, 2);
  const result = loadToolExposureNames({
    names: ["old_tool", "new_tool"],
    authorized: [authorized[2]!],
    available: visible,
    state,
    maxLoadedTools: 2,
  });

  assertEquals(result.matches.map((match) => [match.name, match.status]), [
    ["old_tool", "available"],
    ["new_tool", "loaded"],
  ]);
  assertEquals(result.notLoaded, []);
  assertEquals([...state.loadedToolNames], ["old_tool", "new_tool"]);
});

it("exact names calls in one step never evict what an earlier call reported", () => {
  // A model can emit several names calls in one turn. Each result is already
  // on its way to the model, so a later call must not unload an earlier one's.
  const authorized = ["a", "b", "c", "d"].map((name) => definition(`tool_${name}`, "A tool"));
  const state = createToolExposureState();
  const step = createToolExposurePlan({ authorized, mode: "deferred", state });
  const first = loadToolExposureNames({
    names: ["tool_a", "tool_b"],
    authorized,
    state,
    maxLoadedTools: 2,
    step,
  });
  const second = loadToolExposureNames({
    names: ["tool_c", "tool_a", "tool_d"],
    authorized,
    state,
    maxLoadedTools: 2,
    step,
  });

  assertEquals(first.matches.map((match) => match.name), ["tool_a", "tool_b"]);
  assertEquals(second.matches.map((match) => match.name), ["tool_a"]);
  assertEquals(second.notLoaded, ["tool_c", "tool_d"]);
  assertEquals([...state.loadedToolNames].sort(), ["tool_a", "tool_b"]);

  // The next step is a new batch: its calls replace the oldest loaded names.
  const next = loadToolExposureNames({
    names: ["tool_c"],
    authorized,
    state,
    maxLoadedTools: 2,
    step: createToolExposurePlan({ authorized, mode: "deferred", state }),
  });
  assertEquals(next.matches.map((match) => match.name), ["tool_c"]);
  assertEquals(next.notLoaded, []);
  assertEquals(state.loadedToolNames.size, 2);
  assertEquals(state.loadedToolNames.has("tool_c"), true);
});

it("exact names calls in one step share the loaded-tool limit", () => {
  const authorized = ["a", "b", "c"].map((name) => definition(`tool_${name}`, "A tool"));
  const state = createToolExposureState(["tool_c"]);
  const step = createToolExposurePlan({ authorized, mode: "deferred", state });
  loadToolExposureNames({ names: ["tool_a"], authorized, state, maxLoadedTools: 2, step });
  const second = loadToolExposureNames({
    names: ["tool_b", "tool_c"],
    authorized,
    state,
    maxLoadedTools: 2,
    step,
  });

  // One slot was left after the first call; it goes to the first new name.
  assertEquals(second.matches.map((match) => match.name), ["tool_b"]);
  assertEquals(second.notLoaded, ["tool_c"]);
  assertEquals([...state.loadedToolNames], ["tool_a", "tool_b"]);
});

it("every loading mode in one step shares the reservations", () => {
  const authorized = ["a", "b", "c"].map((name) => definition(`tool_${name}`, "A tool"));

  // names first: a later query reports a miss instead of evicting a reported tool.
  const namesFirst = createToolExposureState();
  const namesStep = createToolExposurePlan({ authorized, mode: "deferred", state: namesFirst });
  loadToolExposureNames({
    names: ["tool_a", "tool_b"],
    authorized,
    state: namesFirst,
    maxLoadedTools: 2,
    step: namesStep,
  });
  const query = searchToolExposure({
    query: "tool_c",
    authorized,
    state: namesFirst,
    maxLoadedTools: 2,
    step: namesStep,
  });
  assertEquals(query.matches, []);
  assertEquals(query.miss, true);
  // The tool matched: the result says the limit kept it out, not that nothing matched.
  assertEquals(query.notLoaded, ["tool_c"]);
  assertEquals([...namesFirst.loadedToolNames].sort(), ["tool_a", "tool_b"]);

  // query first: later names keep the query result and load only what fits.
  const queryFirst = createToolExposureState();
  const queryStep = createToolExposurePlan({ authorized, mode: "deferred", state: queryFirst });
  const loaded = searchToolExposure({
    query: "tool_c",
    authorized: [authorized[2]!],
    state: queryFirst,
    maxLoadedTools: 2,
    step: queryStep,
  });
  const names = loadToolExposureNames({
    names: ["tool_a", "tool_b"],
    authorized,
    state: queryFirst,
    maxLoadedTools: 2,
    step: queryStep,
  });
  assertEquals(loaded.matches.map((match) => match.name), ["tool_c"]);
  assertEquals(names.matches.map((match) => match.name), ["tool_a"]);
  assertEquals(names.notLoaded, ["tool_b"]);
  assertEquals([...queryFirst.loadedToolNames].sort(), ["tool_a", "tool_c"]);
});

it("a tool evicted earlier in the step is not reported as available", () => {
  const oldTool = definition("old_tool", "Old tool");
  const newTool = definition("new_tool", "New tool");
  const state = createToolExposureState(["old_tool"]);
  const step = createToolExposurePlan({
    authorized: [oldTool, newTool],
    mode: "deferred",
    state,
  });
  // The step plan shows old_tool as visible for every call of the turn.
  const call = (names: string[]) =>
    loadToolExposureNames({
      names,
      authorized: [newTool],
      available: [oldTool],
      state,
      maxLoadedTools: 1,
      step,
    });

  assertEquals(call(["new_tool"]).matches.map((match) => match.name), ["new_tool"]);
  const evicted = call(["old_tool"]);
  assertEquals(evicted.matches, []);
  assertEquals(evicted.notLoaded, ["old_tool"]);
  assertEquals([...state.loadedToolNames], ["new_tool"]);

  const search = searchToolExposure({
    query: "old_tool",
    authorized: [],
    available: [oldTool],
    state,
    maxLoadedTools: 1,
    step,
  });
  assertEquals(search.matches, []);
  assertEquals(search.miss, true);
});

it("a query blocked by the limit still returns a tool the model can call", () => {
  const evictedTool = definition("release_reader", "Read a release");
  const visibleTool = definition("release_reader_summary", "Read a release summary");
  const newTool = definition("new_tool", "New tool");
  const state = createToolExposureState(["release_reader"]);
  const step = createToolExposurePlan({
    authorized: [evictedTool, visibleTool, newTool],
    mode: "deferred",
    state,
  });
  loadToolExposureNames({
    names: ["new_tool"],
    authorized: [newTool],
    available: [evictedTool, visibleTool],
    state,
    maxLoadedTools: 1,
    step,
  });

  // release_reader was evicted and cannot load again; the other match is visible.
  const result = searchToolExposure({
    query: "read release",
    authorized: [],
    available: [evictedTool, visibleTool],
    state,
    maxLoadedTools: 1,
    step,
  });
  assertEquals(result.matches.map((match) => [match.name, match.status]), [
    ["release_reader_summary", "available"],
  ]);
  assertEquals(result.miss, false);
  assertEquals(result.notLoaded, ["release_reader"]);
});

it("metadata modes read and reserve the step as earlier calls left it", () => {
  const oldTool = definition("old_tool", "Old tool");
  const newTool = definition("new_tool", "New tool");
  const plan = (state: ReturnType<typeof createToolExposureState>) =>
    createToolExposurePlan({ authorized: [oldTool, newTool], mode: "deferred", state });
  const load = (
    state: ReturnType<typeof createToolExposureState>,
    step: ReturnType<typeof plan>,
  ) =>
    loadToolExposureNames({
      names: ["new_tool"],
      authorized: readStepToolExposure({ plan: step, state }).deferred,
      available: readStepToolExposure({ plan: step, state }).available,
      state,
      maxLoadedTools: 1,
      step,
    });

  // A metadata call reported old_tool as available: a later load does not evict it.
  const reserved = createToolExposureState(["old_tool"]);
  const reservedStep = plan(reserved);
  reserveStepToolNames({ plan: reservedStep, state: reserved, names: ["old_tool"] });
  assertEquals(load(reserved, reservedStep).notLoaded, ["new_tool"]);
  assertEquals([...reserved.loadedToolNames], ["old_tool"]);

  // Without that report the load evicts it, and it reads as deferred afterwards.
  const evicted = createToolExposureState(["old_tool"]);
  const evictedStep = plan(evicted);
  assertEquals(
    readStepToolExposure({ plan: evictedStep, state: evicted }).available.map((tool) => tool.name),
    ["old_tool"],
  );
  assertEquals(load(evicted, evictedStep).notLoaded, []);
  const after = readStepToolExposure({ plan: evictedStep, state: evicted });
  assertEquals(after.available.map((tool) => tool.name), []);
  assertEquals(after.deferred.map((tool) => tool.name).includes("old_tool"), true);
});

it("exact names resolve past the ranked-search candidate limit", () => {
  const authorized = Array.from(
    { length: 4_100 },
    (_, index) => definition(`catalog_tool_${String(index).padStart(4, "0")}`, "Catalog tool"),
  );
  const result = loadToolExposureNames({
    names: ["catalog_tool_4099"],
    authorized,
    state: createToolExposureState(),
  });

  assertEquals(result.matches.map((match) => match.name), ["catalog_tool_4099"]);
  assertEquals(result.notFound, []);
});

it("exact names reject accessor and Proxy lists without running them", () => {
  let reads = 0;
  const accessor: unknown[] = ["get_release"];
  Object.defineProperty(accessor, 1, {
    enumerable: true,
    get() {
      reads++;
      return "create_release";
    },
  });
  const proxy = new Proxy(["get_release"], {
    get(target, key, receiver) {
      reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  for (const invalid of [accessor, proxy]) {
    assertThrows(() => parseToolSearchNames(invalid), Error, "veryfront__tool_search names");
  }
  assertEquals(reads, 0);
});

it("exact names load one tool per requested name across case variants", () => {
  const state = createToolExposureState();
  const result = loadToolExposureNames({
    names: ["Get_Release"],
    authorized: [
      definition("get_release", "Read a release"),
      definition("GET_RELEASE", "Read a release"),
      definition("Get_Release", "Read a release"),
    ],
    available: [definition("get_RELEASE", "Read a release")],
    state,
  });

  assertEquals(result.matches.map((match) => match.name), ["Get_Release"]);
  assertEquals(result.notLoaded, []);
  assertEquals([...state.loadedToolNames], ["Get_Release"]);
});

it("exact names accept one to five non-empty names", () => {
  assertEquals(parseToolSearchNames(["get_release", " get_release ", "create_release"]), [
    "get_release",
    "create_release",
  ]);
  for (
    const invalid of [
      [],
      ["a", "b", "c", "d", "e", "f"],
      ["get_release", ""],
      ["get_release", 3],
      "get_release",
      [`${"x".repeat(257)}`],
    ]
  ) {
    assertThrows(
      () => parseToolSearchNames(invalid),
      Error,
      "veryfront__tool_search names",
      JSON.stringify(invalid).slice(0, 40),
    );
  }
});

it("form_input activation survives a private checkpoint and current-authorization restore", () => {
  const authorized = [
    definition("form_input", "Ask the user for structured input"),
    definition("load_skill", "Load a configured skill"),
  ];
  const state = createToolExposureState();
  const initial = createToolExposurePlan({
    authorized,
    mode: "deferred",
    state,
  });
  assertEquals(initial.visible.map((tool) => tool.name), ["load_skill", TOOL_SEARCH_TOOL_NAME]);

  const search = searchToolExposure({
    query: "form_input",
    authorized: initial.deferred,
    state,
  });
  assertEquals(search.matches.map((match) => match.name), ["form_input"]);

  const restored = restoreToolExposureState(
    createToolExposureCheckpoint(authorized, state),
    authorized,
  );
  const resumed = createToolExposurePlan({
    authorized,
    mode: "deferred",
    state: restored,
  });
  assertEquals(resumed.visible.map((tool) => tool.name), ["form_input", "load_skill"]);
  assertEquals(resumed.deferred, []);
});

it("deferred exposure reserves bootstrap and search inside the provider tool budget", () => {
  const remoteCatalog = Array.from(
    { length: 130 },
    (_, index) => definition(`catalog_tool_${String(index).padStart(3, "0")}`, "Catalog tool"),
  );
  const authorized = [
    definition("form_input", "Ask the user for structured input"),
    definition("load_skill", "Load a configured skill"),
    ...remoteCatalog,
  ];
  const state = restoreToolExposureState({
    version: 1,
    loadedToolNames: remoteCatalog.map((tool) => tool.name),
  }, authorized);
  const plan = createToolExposurePlan({
    authorized,
    mode: "deferred",
    state,
    maxVisibleTools: 128,
  });

  assertEquals(plan.visible.length, 128);
  assertEquals(plan.visible.some((tool) => tool.name === "form_input"), false);
  assertEquals(plan.visible.some((tool) => tool.name === "load_skill"), true);
  assertEquals(plan.visible.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME), true);
  assertEquals(plan.maxLoadedTools, 126);
  assertEquals(state.loadedToolNames.size, 126);
  assertEquals(state.loadedToolNames.has("catalog_tool_000"), false);
  assertEquals(state.loadedToolNames.has("catalog_tool_129"), true);
});

it("deferred exposure uses the full provider budget once the exact-fit catalog is loaded", () => {
  const remoteCatalog = Array.from(
    { length: 126 },
    (_, index) => definition(`catalog_tool_${String(index).padStart(3, "0")}`, "Catalog tool"),
  );
  const authorized = [
    definition("form_input", "Ask the user for structured input"),
    definition("load_skill", "Load a configured skill"),
    ...remoteCatalog,
  ];
  const state = createToolExposureState([
    "form_input",
    ...remoteCatalog.map((tool) => tool.name),
  ]);

  const plan = createToolExposurePlan({
    authorized,
    mode: "deferred",
    state,
    maxVisibleTools: 128,
  });

  assertEquals(plan.visible.length, 128);
  assertEquals(plan.visible.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME), false);
  assertEquals(plan.deferred, []);
  assertEquals(plan.maxLoadedTools, 127);
  assertEquals(state.loadedToolNames.size, 127);
});

it("exact-fit deferred exposure loads the final schema without exceeding the provider budget", () => {
  const remoteCatalog = Array.from(
    { length: 126 },
    (_, index) => definition(`catalog_tool_${String(index).padStart(3, "0")}`, "Catalog tool"),
  );
  const authorized = [
    definition("form_input", "Ask the user for structured input"),
    definition("load_skill", "Load a configured skill"),
    ...remoteCatalog,
  ];
  const state = createToolExposureState([
    "form_input",
    ...remoteCatalog.slice(0, 125).map((tool) => tool.name),
  ]);

  const searchStep = createToolExposurePlan({
    authorized,
    mode: "deferred",
    state,
    maxVisibleTools: 128,
  });
  assertEquals(searchStep.visible.length, 128);
  assertEquals(searchStep.deferred.map((tool) => tool.name), ["catalog_tool_125"]);
  assertEquals(searchStep.maxLoadedTools, 127);

  const search = searchToolExposure({
    query: "catalog_tool_125",
    authorized: searchStep.deferred,
    state,
    maxLoadedTools: searchStep.maxLoadedTools,
  });
  assertEquals(search.loadedCount, 1);
  assertEquals(state.loadedToolNames.size, 127);

  const loadedStep = createToolExposurePlan({
    authorized,
    mode: "deferred",
    state,
    maxVisibleTools: 128,
  });
  assertEquals(loadedStep.visible.length, 128);
  assertEquals(loadedStep.deferred, []);
  assertEquals(loadedStep.visible.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME), false);
});

it("keeps the hosted framework loader visible when a local skill loader is also authorized", () => {
  const authorized = [
    definition("load_skill", "Project-owned loader"),
    definition("veryfront__load_skill", "Framework skill loader"),
  ];
  const state = createToolExposureState();
  const initial = createToolExposurePlan({ authorized, mode: "deferred", state });
  assertEquals(initial.visible.map((tool) => tool.name), [
    "veryfront__load_skill",
    TOOL_SEARCH_TOOL_NAME,
  ]);
  assertEquals(initial.deferred.map((tool) => tool.name), ["load_skill"]);
  const searched = searchToolExposure({
    query: "load_skill",
    authorized: initial.deferred,
    available: initial.visible,
    state,
  });
  assertEquals(searched.matches.map((tool) => tool.name), ["load_skill"]);
  const loaded = createToolExposurePlan({ authorized, mode: "deferred", state });
  assertEquals(loaded.visible.map((tool) => tool.name), ["load_skill", "veryfront__load_skill"]);
  assertEquals(
    createToolExposurePlan({ authorized, mode: "eager", state: createToolExposureState() }).visible,
    authorized,
  );
  assertEquals(
    createToolExposurePlan({
      authorized,
      mode: "deferred",
      state: createToolExposureState(),
      bootstrapToolNames: new Set(["load_skill", "veryfront__load_skill"]),
    }).visible.map((tool) => tool.name),
    ["load_skill", "veryfront__load_skill"],
  );
});

it("deferred exposure exposes canonical load_skill as a bootstrap tool", () => {
  const state = createToolExposureState();

  const plan = createToolExposurePlan({
    authorized: [
      definition("veryfront__load_skill", "Load a configured skill"),
      definition("other_tool", "Other deferred tool"),
    ],
    mode: "deferred",
    state,
  });

  assertEquals(
    plan.visible.map((tool) => tool.name),
    ["veryfront__load_skill", TOOL_SEARCH_TOOL_NAME],
  );
});

it("deferred exposure prunes revoked and bootstrap names before budget eviction", () => {
  const retained = definition("retained_tool", "Retained deferred tool");
  const authorized = [
    definition("form_input", "Ask the user for structured input"),
    definition("load_skill", "Load a configured skill"),
    retained,
    definition("other_tool", "Other deferred tool"),
  ];
  const state = createToolExposureState([
    retained.name,
    "revoked_tool",
    "form_input",
    "load_skill",
  ]);

  const plan = createToolExposurePlan({
    authorized,
    mode: "deferred",
    state,
    maxVisibleTools: 4,
  });

  assertEquals([...state.loadedToolNames], [retained.name, "form_input"]);
  assertEquals(
    plan.visible.map((tool) => tool.name),
    ["form_input", "load_skill", retained.name, TOOL_SEARCH_TOOL_NAME],
  );
});

it("tool search evicts the oldest loaded schema before activating a new match at capacity", () => {
  const remoteCatalog = Array.from(
    { length: 130 },
    (_, index) => definition(`catalog_tool_${String(index).padStart(3, "0")}`, "Catalog tool"),
  );
  const state = createToolExposureState();
  for (const tool of remoteCatalog.slice(0, 125)) {
    searchToolExposure({
      query: tool.name,
      authorized: remoteCatalog,
      state,
      maxLoadedTools: 125,
    });
  }
  const result = searchToolExposure({
    query: "catalog_tool_129",
    authorized: remoteCatalog,
    state,
    maxLoadedTools: 125,
  });

  assertEquals(result.matches.map((match) => match.name), ["catalog_tool_129"]);
  assertEquals(state.loadedToolNames.size, 125);
  assertEquals(state.loadedToolNames.has("catalog_tool_000"), false);
  assertEquals(state.loadedToolNames.has("catalog_tool_129"), true);
});

it("tool search never returns tools outside the currently authorized executable catalog", () => {
  assertEquals(
    searchToolExposure({
      query: "list agents",
      authorized: catalog,
      state: createToolExposureState(),
    }).matches,
    [],
  );
});

it("tool exposure checkpoints are private, ordered, and restore only currently authorized tools", () => {
  const authorized = catalog.slice(0, 3);
  const state = createToolExposureState(["get_release", "create_release", "get_release"]);
  const checkpoint = createToolExposureCheckpoint(authorized, state);
  assertEquals(checkpoint.version, 2);
  assertEquals(checkpoint.loadedToolNames, ["get_release", "create_release"]);

  assertEquals(
    [...restoreToolExposureState(checkpoint, authorized).loadedToolNames].sort(),
    ["create_release", "get_release"],
  );
  assertEquals(
    [...restoreToolExposureState(checkpoint, [authorized[0]!]).loadedToolNames],
    ["get_release"],
  );
  assertEquals(
    [...restoreToolExposureState({ ...checkpoint, version: 3 }, authorized).loadedToolNames],
    [],
  );
});

it("tool exposure checkpoint restoration upgrades legacy v1 order deterministically", () => {
  const authorized = [
    definition("a_legacy_oldest", "Legacy sorted first"),
    definition("z_legacy_newer", "Legacy sorted last"),
  ];

  assertEquals(
    [
      ...restoreToolExposureState({
        version: 1,
        loadedToolNames: ["z_legacy_newer", "a_legacy_oldest"],
      }, authorized).loadedToolNames,
    ],
    ["a_legacy_oldest", "z_legacy_newer"],
  );
});

it("tool exposure checkpoints preserve eviction recency across restoration", () => {
  const authorized = [
    definition("z_oldest", "Oldest loaded tool"),
    definition("a_newer", "Newer loaded tool"),
    definition("m_next", "Next loaded tool"),
  ];
  const checkpoint = createToolExposureCheckpoint(
    authorized,
    createToolExposureState(["z_oldest", "a_newer"]),
  );
  const restored = restoreToolExposureState(checkpoint, authorized);

  searchToolExposure({
    query: "m_next",
    authorized,
    state: restored,
    maxLoadedTools: 2,
  });

  assertEquals(checkpoint.loadedToolNames, ["z_oldest", "a_newer"]);
  assertEquals([...restored.loadedToolNames], ["a_newer", "m_next"]);
});

it("tool exposure checkpoints canonicalize authorized loaded names", () => {
  const authorized = [
    definition("get_release", "get_release tool"),
    definition("list_projects", "list_projects tool"),
  ];
  const state = createToolExposureState([
    "list_projects",
    "get_release",
    "list_projects",
    "not_authorized",
  ]);

  assertEquals(createToolExposureCheckpoint(authorized, state), {
    version: 2,
    loadedToolNames: ["list_projects", "get_release"],
  });
});

it("tool exposure checkpoints round-trip every non-empty tool id accepted by the factory", () => {
  const authorized = [definition("release marker", "Read the release marker")];
  const checkpoint = createToolExposureCheckpoint(
    authorized,
    createToolExposureState(["release marker"]),
  );

  assertEquals(checkpoint.loadedToolNames, ["release marker"]);
  assertEquals(
    [...restoreToolExposureState(checkpoint, authorized).loadedToolNames],
    ["release marker"],
  );
});

it("tool exposure checkpoint restoration fails closed and reauthorizes names", () => {
  const authorized = [
    definition("still_authorized", "Still authorized"),
    definition("other_authorized", "Other authorized"),
  ];
  const restore = (checkpoint: {
    version: number;
    loadedToolNames?: unknown;
  }) => [...restoreToolExposureState(checkpoint, authorized).loadedToolNames];

  assertEquals(
    restore({
      version: 3,
      loadedToolNames: ["still_authorized"],
    }),
    [],
  );
  assertEquals(
    restore({
      version: 1,
      loadedToolNames: ["still_authorized", ""],
    }),
    [],
  );
  assertEquals(
    restore({
      version: 1,
      loadedToolNames: ["still_authorized", 42],
    }),
    [],
  );
  assertEquals(
    restore({
      version: 1,
      loadedToolNames: ["revoked", "unknown"],
    }),
    [],
  );

  assertEquals(
    restore({
      version: 1,
      loadedToolNames: ["still_authorized", "revoked"],
    }),
    ["still_authorized"],
  );
});

it("new and child runs start with fresh tool exposure state", () => {
  const parent = createToolExposureState(["get_release"]);
  const child = createToolExposureState();

  assertEquals([...parent.loadedToolNames], ["get_release"]);
  assertEquals([...child.loadedToolNames], []);
});

it("veryfront__tool_search is reserved only when deferred framework search is injected", () => {
  const customSearch = definition("veryfront__tool_search", "Custom eager search");
  const eager = createToolExposurePlan({
    authorized: [customSearch],
    mode: "eager",
    state: createToolExposureState(),
  });
  assertEquals(eager.visible, [customSearch]);

  let message = "";
  try {
    createToolExposurePlan({
      authorized: [customSearch],
      mode: "deferred",
      state: createToolExposureState(),
    });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert(message.includes("reserved"));
});

const VERYFRONT_LIST_TOOL_NAMES = [
  "list_accessible_agents",
  "list_agent_runs",
  "list_agent_templates",
  "list_agent_tool_references",
  "list_agent_workers",
  "list_agents",
  "list_child_agent_runs",
  "list_child_agent_runs_by_parent_conversation",
  "list_connected_agents",
  "list_eval_runs",
  "list_evals",
  "list_external_files",
  "list_files",
  "list_input_requests",
  "list_integrations",
  "list_models",
  "list_projects",
  "list_prompts",
  "list_releases",
  "list_resources",
  "list_sandbox_background_commands",
  "list_sandbox_sessions",
  "list_schedules",
  "list_skills",
  "list_tasks",
  "list_tools",
  "list_uploads",
  "list_workflows",
];

const CATALOG_NAMESPACE_DESCRIPTION =
  "Get detailed configuration, available tool IDs, and input schemas for an integration. " +
  "Use this for integration tool IDs in these namespaces: confluence, github, jira, salesforce.";

function integrationDiscoveryCatalog(): ToolDefinition[] {
  return [
    ...VERYFRONT_LIST_TOOL_NAMES.map((name) =>
      definition(name, `List ${name.slice("list_".length).replaceAll("_", " ")}`)
    ),
    definition("get_integration", CATALOG_NAMESPACE_DESCRIPTION, "integration namespace name"),
  ];
}

it("tool search ranks a rare description term above a common name term", () => {
  const matches = searchToolExposure({
    query: "list github issues",
    authorized: integrationDiscoveryCatalog(),
    state: createToolExposureState(),
  }).matches.map((match) => match.name);

  assertEquals(matches[0], "get_integration");
  assertEquals(matches.filter((name) => name.startsWith("list_agent")), []);
});

it("tool search resolves a canonical integration tool id to its namespace", () => {
  // Every one of these word-splits onto a platform tool that would otherwise win:
  // `list_projects`, `list_...`, and the `search_*` family all share the generic
  // half of the id. Resolving the namespace is what keeps the wrong tool out.
  for (
    const query of [
      "jira__list_projects",
      "jira__list_comments",
      "jira__list_sites",
      "jira__search_users",
      "github__list_repos",
    ]
  ) {
    assertEquals(
      searchToolExposure({
        query,
        authorized: integrationDiscoveryCatalog(),
        state: createToolExposureState(),
      }).matches.map((match) => match.name),
      ["get_integration"],
      `canonical id ${query} must resolve to its namespace`,
    );
  }
});

it("tool search prefers an authorized integration tool over its namespace catalog entry", () => {
  const result = searchToolExposure({
    query: "jira__list_projects",
    authorized: [
      ...integrationDiscoveryCatalog(),
      definition("jira__list_projects", "List Jira projects on a site"),
    ],
    state: createToolExposureState(),
  });

  assertEquals(result.matches[0]?.name, "jira__list_projects");
});

it("an unavailable exact Gmail action does not load an attachment action", () => {
  const result = searchToolExposure({
    query: "gmail__list_emails",
    authorized: [definition("gmail__upload_attachment", "Download a Gmail attachment")],
    state: createToolExposureState(),
  });
  assertEquals(result.matches, []);
  assertEquals(result.loadedCount, 0);
  assertEquals(result.miss, true);
});

it("an unavailable exact action discovers catalog guidance without sibling actions", () => {
  const result = searchToolExposure({
    query: "gmail__list_emails",
    authorized: [
      definition("get_integration", "Inspect the Gmail integration and available actions"),
      definition("gmail__upload_attachment", "Download a Gmail attachment"),
    ],
    state: createToolExposureState(),
  });
  assertEquals(result.matches.map((match) => match.name), ["get_integration"]);
});

it("tool search does not let a same-named local tool satisfy a canonical id", () => {
  // `jira__list_projects` and the local id `jira_list_projects` normalize to the
  // same text, and the registry permits any local id without `__`. A phrase match
  // must not hand back the local tool for a canonical query.
  const result = searchToolExposure({
    query: "jira__list_projects",
    authorized: [
      ...integrationDiscoveryCatalog(),
      definition("jira_list_projects", "A project-local tool that is not the Jira integration"),
    ],
    state: createToolExposureState(),
  });

  assertEquals(result.matches.map((match) => match.name), ["get_integration"]);
});

it("tool search keeps a malformed namespace-shaped query off local tools", () => {
  // `jira__list__projects` is not a valid canonical id, but `__` is reserved for
  // the integration namespace and local ids may not contain it. Normalization
  // collapses it onto the local `jira_list_projects`, which must not win.
  const authorized = [
    ...integrationDiscoveryCatalog(),
    definition("jira_list_projects", "A project-local tool that is not the Jira integration"),
  ];

  for (const query of ["jira__list__projects", "JIRA__LIST_PROJECTS", "jira__list_projects "]) {
    assertEquals(
      searchToolExposure({ query, authorized, state: createToolExposureState() }).matches.map((
        match,
      ) => match.name),
      ["get_integration"],
      `namespace-shaped query ${JSON.stringify(query)} must not resolve to a local tool`,
    );
  }
});

it("tool search resolves a namespace that itself contains an underscore", () => {
  // The grammar permits `_` inside a namespace segment, but candidate text has
  // underscores rewritten to spaces, so an un-normalized namespace never matches.
  assertEquals(
    searchToolExposure({
      query: "foo_bar__list_items",
      authorized: [
        definition("get_integration", "Tool ids and schemas. Namespaces: foo_bar, jira."),
        definition("list_items", "List items in this project"),
      ],
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["get_integration"],
  );
});

it("tool search matches a canonical namespace as a whole token", () => {
  // `exa` is a real integration name. Substring evidence would admit anything
  // whose text merely contains `example`, which is most of a catalog.
  assertEquals(
    searchToolExposure({
      query: "exa__search",
      authorized: [
        definition("get_integration", "Tool ids and schemas. Namespaces: exa, jira."),
        definition("run_sample", "Runs the example workflow", "an example value"),
      ],
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["get_integration"],
  );
});

it("tool search falls back to the local id when a canonical query has no integration match", () => {
  const authorized = [
    definition("list_files", "List project files"),
    definition("list_files_archive", "List archived files"),
    definition("github__list_files", "List files in a GitHub repository"),
    definition("veryfront_list_files", "A local tool that only shares normalized text"),
  ];
  for (const query of ["veryfront__list_files", "VERYFRONT__LIST_FILES"]) {
    const state = createToolExposureState();
    const result = searchToolExposure({ query, authorized, state });
    assertEquals(result.matches.map((match) => match.name), ["list_files"], query);
    assertEquals(result.loadedCount, 1);
    assertEquals([...state.loadedToolNames], ["list_files"]);
  }

  assertEquals(
    searchToolExposure({
      query: "veryfront__list_files",
      authorized: [],
      available: [definition("list_files", "List project files")],
      state: createToolExposureState(),
    }).matches,
    [{ name: "list_files", description: "List project files", status: "available" }],
  );
});

it("tool search never strips a non-platform namespace onto a local tool", () => {
  // Only `veryfront__` aliases local platform tools. Another namespace with no
  // integration evidence is a miss, not a project tool that happens to share the id.
  for (const query of ["github__list_files", "jira__list_files", "GITHUB__LIST_FILES"]) {
    const state = createToolExposureState();
    const result = searchToolExposure({
      query,
      authorized: [definition("list_files", "List project files")],
      available: [definition("read_file", "Read a project file")],
      state,
    });
    assertEquals(result.miss, true, query);
    assertEquals(result.matches, [], query);
    assertEquals([...state.loadedToolNames], [], query);
  }
  assertEquals(
    searchToolExposure({
      query: "github__list_files",
      authorized: [],
      available: [definition("list_files", "List project files")],
      state: createToolExposureState(),
    }).matches,
    [],
  );
});

it("tool search does not replace missing canonical actions with sibling or local ids", () => {
  // Namespace evidence must not substitute a sibling action or a local tool.
  assertEquals(
    searchToolExposure({
      query: "jira__list_files",
      authorized: [
        definition("list_files", "List project files"),
        definition("jira__list_projects", "List Jira projects on a site"),
      ],
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    [],
  );
  assertEquals(
    searchToolExposure({
      query: "veryfront__list_files",
      authorized: [
        definition("list_files", "List project files"),
        definition("veryfront__list_projects", "List Veryfront projects"),
      ],
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    [],
  );
  // A malformed canonical query has no local id to fall back to.
  assertEquals(
    searchToolExposure({
      query: "veryfront__list__files",
      authorized: [definition("list_files", "List project files")],
      state: createToolExposureState(),
    }).miss,
    true,
  );
});

it("tool search accepts canonical ids with the authorization layer's segment grammar", () => {
  // The authoritative grammar allows consecutive and trailing separators; search
  // must not be stricter, or it disagrees with authorization about what an id is.
  assertEquals(
    searchToolExposure({
      query: "github__list-issues-",
      authorized: integrationDiscoveryCatalog(),
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["get_integration"],
  );
});

it("tool search matches a full-coverage candidate in a single-tool catalog", () => {
  // With one candidate every term matches everything, so no term can clear the
  // selectivity floor. Full term coverage is its own evidence: there is no
  // competing candidate for the floor to protect against.
  assertEquals(
    searchToolExposure({
      query: "create project",
      authorized: [definition("create_file", "Create a project file")],
      state: createToolExposureState(),
    }).matches.map((match) => match.name),
    ["create_file"],
  );
});

it("tool search reports a miss when no candidate matches a selective term", () => {
  assertEquals(
    searchToolExposure({
      query: "list spreadsheet macros",
      authorized: integrationDiscoveryCatalog(),
      state: createToolExposureState(),
    }),
    { matches: [], resultCount: 0, loadedCount: 0, miss: true },
  );
});

it("tool search still resolves a bare platform tool id to its exact name match", () => {
  assertEquals(
    searchToolExposure({
      query: "list_projects",
      authorized: integrationDiscoveryCatalog(),
      state: createToolExposureState(),
    }).matches[0]?.name,
    "list_projects",
  );
});

it("an unavailable exact action preserves the canonical platform catalog reader", () => {
  const result = searchToolExposure({
    query: "gmail__list_emails",
    authorized: [
      definition(
        "veryfront__get_integration",
        "Inspect the Gmail integration and available actions",
      ),
      definition("gmail__upload_attachment", "Download a Gmail attachment"),
      definition("veryfront__send_email", "Send a Gmail email"),
    ],
    state: createToolExposureState(),
  });
  assertEquals(result.matches.map((match) => match.name), ["veryfront__get_integration"]);
});

it("does not load an unrelated local action for a missing canonical query", () => {
  const state = createToolExposureState();
  const result = searchToolExposure({
    query: "gmail__list_emails",
    authorized: [definition("archive_messages", "Archive Gmail messages")],
    state,
  });
  assertEquals(result.matches, []);
  assertEquals([...state.loadedToolNames], []);
});

it("tool exposure caps eager schemas at the visible limit, keeping bootstrap tools first", () => {
  const plan = createToolExposurePlan({
    authorized: [
      definition("alpha", "Alpha"),
      definition("beta", "Beta"),
      definition("load_skill", "Load skill"),
    ],
    mode: "eager",
    state: createToolExposureState(),
    bootstrapToolNames: new Set(["load_skill"]),
    maxVisibleTools: 2,
  });

  assertEquals(plan.visible.map((tool) => tool.name), ["alpha", "load_skill"]);
  assertEquals(plan.deferred, []);
});

it("loads an exact namespace group in one query without unrelated tools", () => {
  const authorized = Array.from(
    { length: 12 },
    (_, index) => definition(`outlook__mail_${String(index).padStart(2, "0")}`, "Read mail"),
  );
  authorized.push(definition("outlook_extra__list", "Outlook examples"));
  authorized.push(definition("local_mail", "Outlook mail"));
  const state = createToolExposureState();
  const result = searchToolExposure({ query: "outlook__", authorized, state });
  assertEquals(
    result.matches.map((entry) => entry.name),
    authorized.slice(0, 10).map((t) => t.name),
  );
  assertEquals(result.loadedCount, 10);
  assertEquals(result.remaining, 2);
  assertEquals([...state.loadedToolNames], result.matches.map((entry) => entry.name));
});

it("group queries keep visible and deferred members and respect the schema limit", () => {
  const available = [definition("outlook__a", "Already callable")];
  const authorized = [definition("outlook__b", "Deferred"), definition("outlook__c", "Deferred")];
  const result = searchToolExposure({
    query: "outlook__",
    available,
    authorized,
    state: createToolExposureState(),
    maxLoadedTools: 1,
  });
  assertEquals(result.matches.map((entry) => entry.name), ["outlook__a", "outlook__b"]);
  assertEquals(result.remaining, 1);
  assertEquals(result.notLoaded, ["outlook__c"]);
});

it("group metadata search stays bounded, authorized and does not load schemas", () => {
  const authorized = Array.from(
    { length: 12 },
    (_, index) => definition(`slack__tool_${index}`, "Slack"),
  );
  const result = searchToolExposureMetadata({ query: "slack__", authorized });
  assertEquals(result.matches.length, 10);
  assertEquals(result.remaining, 2);
  assertEquals(result.loadedCount, 0);
  assertEquals(searchToolExposureMetadata({ query: "gmail__", authorized }).miss, true);
});

it("group loading never evicts a member it reports as available", () => {
  const available = [definition("outlook__a", "Already loaded")];
  const state = createToolExposureState(["outlook__a"]);
  const result = searchToolExposure({
    query: "outlook__",
    available,
    authorized: [definition("outlook__b", "Deferred")],
    state,
    maxLoadedTools: 1,
  });
  assertEquals(result.matches.map((entry) => entry.name), ["outlook__a"]);
  assertEquals([...state.loadedToolNames], ["outlook__a"]);
  assertEquals(result.remaining, 1);
});

it("group queries deduplicate available catalog members without consuming a loaded slot", () => {
  const available = [definition("outlook__a", "Already callable")];
  const result = searchToolExposure({
    query: " OUTLOOK__ ",
    available,
    authorized: [...available, definition("outlook__b", "Deferred")],
    state: createToolExposureState(),
    maxLoadedTools: 1,
  });
  assertEquals(result.matches.map((entry) => [entry.name, entry.status]), [[
    "outlook__a",
    "available",
  ], ["outlook__b", "loaded"]]);
  assertEquals(result.loadedCount, 1);
  assertEquals(result.remaining, 0);
});

it("repeated group queries load remaining members across model steps", () => {
  const authorized = Array.from(
    { length: 12 },
    (_, i) => definition(`outlook__mail_${String(i).padStart(2, "0")}`, "Read mail"),
  );
  const state = createToolExposureState();
  for (const limit of [undefined, 30, 11]) {
    state.loadedToolNames.clear();
    const first = createToolExposurePlan({
      authorized,
      mode: "deferred",
      state,
      maxVisibleTools: limit,
    });
    searchToolExposure({
      query: "outlook__",
      authorized: first.deferred,
      available: first.visible,
      state,
      step: first,
      maxLoadedTools: first.maxLoadedTools,
    });
    const second = createToolExposurePlan({
      authorized,
      mode: "deferred",
      state,
      maxVisibleTools: limit,
    });
    const result = searchToolExposure({
      query: "outlook__",
      // Catalog callers can include already visible definitions too.
      authorized,
      available: second.visible,
      state,
      step: second,
      maxLoadedTools: second.maxLoadedTools,
    });
    assertEquals(state.loadedToolNames.size, limit === 11 ? 10 : 12);
    assertEquals(result.remaining, limit === 11 ? 2 : 0);
  }
});

it("unmatched namespace searches preserve integration catalog guidance", () => {
  const authorized = [definition("veryfront__list_integrations", "Find Outlook integrations")];
  assertEquals(
    searchToolExposure({ query: "outlook__", authorized, state: createToolExposureState() }).matches
      .map((m) => m.name),
    ["veryfront__list_integrations"],
  );
  assertEquals(
    searchToolExposureMetadata({ query: "outlook__", authorized }).matches.map((m) => m.name),
    ["veryfront__list_integrations"],
  );
});

it("ranks questions like their unpunctuated phrase for metadata and deferred tools", () => {
  const authorized = [definition("email_replay_list_attachments", "Read attachment ids")];
  for (
    const query of [
      "How can I list attachments?",
      "How can I list attachments？？ ",
      "list attachments?",
    ]
  ) {
    const state = createToolExposureState();
    const expected = ["email_replay_list_attachments"];
    assertEquals(
      searchToolExposureMetadata({ query, authorized }).matches.map((m) => m.name),
      expected,
    );
    assertEquals(
      searchToolExposure({ query, authorized, state }).matches.map((m) => m.name),
      expected,
    );
    assertEquals([...state.loadedToolNames], expected);
  }
});

it("keeps question punctuation out of namespace routing and rejects empty questions", () => {
  const authorized = [definition("jira_list_projects", "List projects")];
  for (const query of ["jira__list_projects?", "?", "？？"]) {
    const state = createToolExposureState();
    assertEquals(searchToolExposureMetadata({ query, authorized }).matches, []);
    assertEquals(searchToolExposure({ query, authorized, state }).matches, []);
    assertEquals(state.loadedToolNames.size, 0);
  }
});

it("loads a platform resource group from catalog metadata without sibling resources", () => {
  const authorized = [
    {
      ...definition("veryfront__list_project_members", "List members"),
      discovery: platform("projects", "members"),
    },
    {
      ...definition("veryfront__get_project_member", "Get member"),
      discovery: platform("projects", "members"),
    },
    {
      ...definition("veryfront__list_files", "List files"),
      discovery: platform("projects", "files"),
    },
    {
      ...definition("outlook__list_members", "List members"),
      discovery: platform("projects", "members"),
    },
    definition("veryfront__unclassified", "No metadata"),
  ];
  const state = createToolExposureState();
  const result = searchToolExposure({ query: "veryfront__projects__members__", authorized, state });
  assertEquals(result.matches.map((entry) => entry.name), [
    "veryfront__get_project_member",
    "veryfront__list_project_members",
  ]);
  assertEquals(result.remaining, 0);
  assertEquals(
    searchToolExposureMetadata({ query: "veryfront__projects__members__", authorized }).matches.map(
      (entry) => entry.name,
    ),
    result.matches.map((entry) => entry.name),
  );
  assertEquals(
    searchToolExposureMetadata({ query: "veryfront__projects__missing__", authorized }).miss,
    true,
  );
});

it("loads title-case catalog resources through the advertised lowercase group", () => {
  const authorized = [{
    ...definition("veryfront__list_project_members", "List project members"),
    discovery: platform("identity-access", "Users"),
  }, {
    ...definition("veryfront__get_project", "Get project"),
    discovery: platform("projects", "Projects"),
  }];
  const query = "veryfront__identity-access__users__";
  const result = searchToolExposure({ query, authorized, state: createToolExposureState() });
  assertEquals(result.matches.map((entry) => entry.name), ["veryfront__list_project_members"]);
  assertEquals(result.loadedCount, 1);
  assertEquals(
    searchToolExposureMetadata({ query, authorized }).matches.map((entry) => entry.name),
    ["veryfront__list_project_members"],
  );
});

it("platform resource groups paginate through the same bounded loading path as apps", () => {
  const authorized = Array.from(
    { length: 12 },
    (_, i) => ({
      ...definition(`veryfront__member_${i}`, "Member"),
      discovery: platform("projects", "members"),
    }),
  );
  const result = searchToolExposure({
    query: "veryfront__projects__members__",
    authorized,
    state: createToolExposureState(),
  });
  assertEquals(result.loadedCount, 10);
  assertEquals(result.remaining, 2);
});

it("directs the model to the listed group instead of inventing a staging resource", () => {
  const search = createToolSearchDefinition();
  assertEquals(search.description.includes("veryfront__projects__members__"), false);
  assert(search.description.includes("listed group prefix"));
});

it("loads an advertised app resource without sibling apps, hidden tools or local aliases", () => {
  const names = ["outlook__get_calendar", "outlook__list_calendars"];
  const authorized = [...names, "outlook__get_event", "gmail__get_calendar", "outlook_calendar"]
    .map((name) => definition(name, "Calendar"));
  authorized.push(hiddenDefinition("outlook__delete_calendar", "Hidden"));
  const query = "outlook__#calendar";
  const metadata = searchToolExposureMetadata({ query, authorized });
  assertEquals(metadata.matches.map((m) => m.name), names);
  assertEquals(metadata.loadedCount, 0);
  const state = createToolExposureState();
  const result = searchToolExposure({ query, authorized, state, maxLoadedTools: 1 });
  assertEquals(result.loadedCount, 1);
  assertEquals([...state.loadedToolNames], names.slice(0, 1));
  assertEquals(result.remaining, 1);
  assertEquals(searchToolExposureMetadata({ query: "outlook__#missing", authorized }).miss, true);
});

it("loads the requested app slice in both modes and preserves exact names", () => {
  const names = Array.from(
    { length: 11 },
    (_, i) => `outlook__op${String(i).padStart(2, "0")}_email`,
  );
  const authorized = [...names, "outlook__op04_draft"].map((name) => definition(name, "Mail"));
  const query = "outlook__#email:op01_email..op09_email";
  const state = createToolExposureState();
  const expected = names.slice(1, 10);
  assertEquals(
    searchToolExposureMetadata({ query, authorized }).matches.map((m) => m.name),
    expected,
  );
  const result = searchToolExposure({ query, authorized, state });
  assertEquals(result.matches.map((m) => m.name), expected);
  assertEquals(result.remaining, 0);
  assertEquals(
    searchToolExposureMetadata({ query: names[0]!, authorized }).matches.map((m) => m.name),
    names.slice(0, 1),
  );
});

it("keeps deferred app tools in the first batch when earlier names are already loaded", () => {
  const available = Array.from({ length: 10 }, (_, i) => definition(`gmail__a${i}_draft`, "Draft"));
  const deferred = definition("gmail__send_draft", "Send");
  const input = { query: "gmail__#draft", available, authorized: [...available, deferred] };
  const metadata = searchToolExposureMetadata(input);
  assertEquals(metadata.matches[0]?.name, deferred.name);
  assertEquals(metadata.remaining, 1);
  const loaded = searchToolExposure({ ...input, state: createToolExposureState() });
  assertEquals(loaded.matches[0]?.name, deferred.name);
  assertEquals(loaded.loadedCount, 1);
  assertEquals(loaded.remaining, 0);
});

it("loads only authorized platform range members in the requested domain and resource", () => {
  const query = "veryfront__projects__members__#veryfront__member_1..veryfront__member_9";
  const discovery = platform("projects", "Members");
  const authorized = [
    ...Array.from(
      { length: 10 },
      (_, i) => ({ ...definition(`veryfront__member_${i}`, "Member"), discovery }),
    ),
    Object.assign(hiddenDefinition("veryfront__member_2_hidden", "Hidden"), { discovery }),
    {
      ...definition("veryfront__member_2_other", "Other"),
      discovery: platform("users", "Members"),
    },
    {
      ...definition("veryfront__member_3_other", "Other"),
      discovery: platform("projects", "Files"),
    },
    definition("veryfront__member_4_other", "No metadata"),
  ];
  const expected = authorized.slice(1, 10).map((t) => t.name);
  const metadata = searchToolExposureMetadata({ query, authorized });
  assertEquals(metadata.matches.map((m) => m.name), expected);
  const state = createToolExposureState();
  const result = searchToolExposure({ query, authorized, state });
  assertEquals([...state.loadedToolNames], expected);
  assertEquals(result.remaining, 0);
  const limited = searchToolExposure({
    query,
    authorized,
    state: createToolExposureState(),
    maxLoadedTools: 3,
  });
  assertEquals(limited.loadedCount, 3);
  assertEquals(limited.remaining, 6);
});

it("keeps all deferred platform range members ahead of visible siblings", () => {
  const member = (name: string) => ({
    ...definition(name, "Member"),
    discovery: platform("projects", "Members"),
  });
  const available = Array.from({ length: 10 }, (_, i) => member(`veryfront__member_${i}`));
  const pending = member("veryfront__member_z");
  const input = {
    query: "veryfront__projects__members__#veryfront__member_0..veryfront__member_z",
    authorized: [...available, pending],
    available,
  };
  assertEquals(searchToolExposureMetadata(input).matches[0]?.name, pending.name);
  const state = createToolExposureState();
  assertEquals(searchToolExposure({ ...input, state }).remaining, 0);
  assertEquals([...state.loadedToolNames], [pending.name]);
});

it("suggests a unique authorized group on a miss without loading it", () => {
  const authorized = [
    {
      ...definition("list_people", "List people"),
      discovery: platform("identity-access", "Users"),
    },
    definition("outlook__get_calendar", "Calendar"),
    definition("outlook__list_calendars", "Calendars"),
    hiddenDefinition("outlokx__read", "Hidden"),
  ];
  for (
    const [query, expected] of [
      ["veryfront__identity-access__usres__", "veryfront__identity-access__users__"],
      ["OUTLOK__", "outlook__"],
      ["outloook__", "outlook__"],
      ["outlook__#calender", "outlook__#calendar"],
    ] as const
  ) {
    const state = createToolExposureState();
    const input = { query, authorized };
    for (
      const result of [searchToolExposureMetadata(input), searchToolExposure({ ...input, state })]
    ) {
      assertEquals(result, {
        matches: [],
        resultCount: 0,
        loadedCount: 0,
        miss: true,
        remaining: 0,
        suggestedGroup: expected,
      }, query);
    }
    assertEquals(state.loadedToolNames.size, 0);
    assert(searchToolExposure({ query: expected, authorized, state }).loadedCount > 0);
  }
});

it("keeps ambiguous, hidden, distant, range and exact action misses literal", () => {
  const authorized = [
    definition("mail__list_items", "List"),
    definition("main__list_items", "List"),
    hiddenDefinition("slack__list_items", "Hidden"),
  ];
  for (const query of ["maix__", "slak__", "outlook__", "mail__#item:a..b", "mail__list_item"]) {
    const result = searchToolExposureMetadata({ query, authorized });
    assertEquals(result.miss, true, query);
    assertEquals(Object.hasOwn(result, "suggestedGroup"), false, query);
  }
  const limited = searchToolExposure({
    query: "mail__",
    authorized,
    state: createToolExposureState(),
    maxLoadedTools: 0,
  });
  assertEquals(Object.hasOwn(limited, "suggestedGroup"), false);
});

it("does not suggest a resource shadowed by a visible definition of the same name", () => {
  const available = [definition("list_people", "Visible reader")];
  const authorized = [{
    ...definition("list_people", "Deferred reader"),
    discovery: platform("identity-access", "Users"),
  }];
  const result = searchToolExposureMetadata({
    query: "veryfront__identity-access__usres__",
    authorized,
    available,
  });
  assertEquals(result.miss, true);
  assertEquals(Object.hasOwn(result, "suggestedGroup"), false);
});

it("fits the list query guidance and search contract within the startup budget", () => {
  const search = createToolSearchDefinition();
  assert(JSON.stringify(search).length <= 1800);
  assert(search.description.includes("list only"));
});

it("resolves compact platform queries like their full forms in previews and loads", () => {
  const discovery = platform("projects", "Files");
  const authorized = [
    ...["veryfront__Read", "veryfront__read", "local"].map((name) => ({
      ...definition(name, "Document"),
      discovery,
    })),
    { ...definition("veryfront__Read_other", "Other"), discovery: platform("agents", "Files") },
    { ...definition("outlook__read", "Mail"), discovery },
    Object.assign(hiddenDefinition("veryfront__Read_hidden", "Hidden"), { discovery }),
  ];
  for (
    const [query, full, expected] of [
      ["@projects/files", "veryfront__projects__files__", [
        "local",
        "veryfront__Read",
        "veryfront__read",
      ]],
      [
        "projects/files#Read..Read",
        "veryfront__projects__files__#veryfront__Read..veryfront__Read",
        ["veryfront__Read"],
      ],
      [
        "@projects/files#Read..Read",
        "veryfront__projects__files__#veryfront__Read..veryfront__Read",
        ["veryfront__Read"],
      ],
      [
        "@projects/files#Read..read",
        "veryfront__projects__files__#veryfront__Read..veryfront__read",
        ["veryfront__Read", "veryfront__read"],
      ],
    ] satisfies [string, string, string[]][]
  ) {
    const preview = searchToolExposureMetadata({ query, authorized });
    assertEquals(preview.matches.map((m) => m.name), expected);
    assertEquals(preview, searchToolExposureMetadata({ query: full, authorized }));
    const state = createToolExposureState();
    const result = searchToolExposure({ query, authorized, state });
    assertEquals(
      result,
      searchToolExposure({ query: full, authorized, state: createToolExposureState() }),
    );
    assertEquals([...state.loadedToolNames], expected);
  }
  assertEquals(
    searchToolExposureMetadata({ query: "@projects/fiels", authorized }).suggestedGroup,
    "veryfront__projects__files__",
  );
});

it("loads all eight eval tools on the first agents/evals search without the map marker", () => {
  const discovery = platform("agents", "Evals");
  const names = [
    "create_eval",
    "create_eval_run",
    "get_eval",
    "get_eval_run",
    "get_eval_run_report",
    "get_eval_source",
    "list_evals",
    "update_eval",
  ].map((id) => "veryfront__" + id);
  const authorized = [
    ...names.map((name) => ({ ...definition(name, "Eval"), discovery })),
    { ...definition("outlook__get_eval", "Mail"), discovery },
    Object.assign(hiddenDefinition("veryfront__delete_eval", "Hidden"), { discovery }),
  ];
  const query = "agents/evals";
  const preview = searchToolExposureMetadata({ query, authorized });
  assertEquals(preview.matches.map((m) => m.name), names);
  assertEquals(preview.remaining, 0);
  const state = createToolExposureState();
  const result = searchToolExposure({ query, authorized, state });
  assertEquals(result.loadedCount, 8);
  assertEquals(result.remaining, 0);
  assertEquals([...state.loadedToolNames], names);
});

it("preserves literal names and ordinary text searches for slash paths", () => {
  const groupTool = {
    ...definition("veryfront__list_evals", "List evals"),
    discovery: platform("agents", "Evals"),
  };
  const authorized = [
    groupTool,
    definition("agents/evals", "Local"),
    definition("read_docs", "Read docs/agents"),
  ];
  for (
    const [query, expected] of [["agents/evals", "agents/evals"], [
      "docs/agents",
      "read_docs",
    ]] as const
  ) {
    const state = createToolExposureState();
    const result = searchToolExposure({ query, authorized, state });
    assertEquals([...state.loadedToolNames], [expected]);
    assertEquals(result.remaining, undefined);
    const preview = searchToolExposureMetadata({ query, authorized });
    assertEquals(preview.matches.map((m) => m.name), [expected]);
    assertEquals(preview.remaining, undefined);
  }
});

it("phrase previews count distinct omitted names across the visible and deferred catalogs", () => {
  const readers = Array.from(
    { length: 12 },
    (_, i) => definition(`reader_${i}`, "Inspect mailbox quota"),
  );
  const query = "mailbox quota";
  const result = searchToolExposureMetadata({
    query,
    available: [readers[0]!],
    authorized: [...readers, readers[11]!, definition("other", "Export documents")],
  });
  assertEquals(result.resultCount, 10);
  assertEquals(new Set(result.matches.map((match) => match.name)).size, 10);
  assertEquals(result.remaining, 2);
  assertEquals(result.loadedCount, 0);
  const exactFit = searchToolExposureMetadata({ query, authorized: readers.slice(0, 10) });
  assertEquals(exactFit.resultCount, 10);
  assertEquals(exactFit.remaining, undefined);
});
