import { remoteMcpDispatchObserver } from "#veryfront/tool/remote-mcp-dispatch.ts";
import "#veryfront/schemas/_test-setup.ts";
import { createApprovedToolStarts } from "#veryfront/tool/approval-start-gate.ts";
import { wrapRemoteToolSourceWithMcpPolicy } from "#veryfront/agent/mcp-tool-policy.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { RemoteToolSource, ToolDefinition, ToolExecutionContext } from "#veryfront/tool";
import {
  createCachedVeryfrontApiToolVisibility,
  filterVeryfrontApiToolDefinitionsByAccessProfile,
  filterVeryfrontApiToolDefinitionsWithAccessProfile,
  parseVeryfrontApiToolAccessProfile,
  resolveVeryfrontApiToolAccessProfileToolName,
} from "./veryfront-api-tool-access.ts";

function remoteTool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} description`,
    parameters: { type: "object", properties: {} },
  };
}

function profile(input: {
  createServerVisibility: "visible" | "hidden";
  deleteServerVisibility: "visible" | "hidden";
  resolvedAt?: string;
  validForMs?: number;
}) {
  return {
    version: 1,
    freshness: {
      resolved_at: input.resolvedAt ?? "2026-01-01T00:00:00.000Z",
      valid_for_ms: input.validForMs ?? 60_000,
      fail_closed_on_expiry: true,
    },
    families: [
      {
        family: "runtime",
        default_decision: {
          visibility: "hidden",
          reason_code: "billing_plan_restriction",
        },
        action_overrides: [
          {
            action: "create_server",
            decision: {
              visibility: input.createServerVisibility,
              reason_code: input.createServerVisibility === "visible"
                ? "allowed"
                : "billing_plan_restriction",
            },
          },
          {
            action: "delete_server",
            decision: {
              visibility: input.deleteServerVisibility,
              reason_code: input.deleteServerVisibility === "visible"
                ? "allowed"
                : "billing_plan_restriction",
            },
          },
        ],
      },
    ],
  };
}

Deno.test("parseVeryfrontApiToolAccessProfile parses the API-owned snake_case contract", () => {
  assertEquals(
    parseVeryfrontApiToolAccessProfile(profile({
      createServerVisibility: "hidden",
      deleteServerVisibility: "visible",
    })),
    {
      version: 1,
      freshness: {
        resolvedAt: "2026-01-01T00:00:00.000Z",
        validForMs: 60_000,
        failClosedOnExpiry: true,
      },
      families: [
        {
          family: "runtime",
          defaultDecision: {
            visibility: "hidden",
            reasonCode: "billing_plan_restriction",
          },
          actionOverrides: [
            {
              action: "create_server",
              decision: {
                visibility: "hidden",
                reasonCode: "billing_plan_restriction",
              },
            },
            {
              action: "delete_server",
              decision: {
                visibility: "visible",
                reasonCode: "allowed",
              },
            },
          ],
        },
      ],
    },
  );
});

Deno.test("filterVeryfrontApiToolDefinitionsByAccessProfile applies action overrides only to mapped API tools", () => {
  const parsed = parseVeryfrontApiToolAccessProfile(profile({
    createServerVisibility: "hidden",
    deleteServerVisibility: "visible",
  }));

  assertEquals(
    filterVeryfrontApiToolDefinitionsByAccessProfile({
      toolDefinitions: [
        remoteTool("create_server"),
        remoteTool("delete_server"),
        remoteTool("update_file"),
      ],
      profile: parsed,
    }).map((tool) => tool.name),
    ["delete_server", "update_file"],
  );
});

Deno.test("filterVeryfrontApiToolDefinitionsByAccessProfile hides mapped tools whose family is absent from the profile", () => {
  const parsed = parseVeryfrontApiToolAccessProfile(profile({
    createServerVisibility: "visible",
    deleteServerVisibility: "visible",
  }));

  assertEquals(
    filterVeryfrontApiToolDefinitionsByAccessProfile({
      toolDefinitions: [
        remoteTool("create_invite"),
        remoteTool("create_project_invitation"),
        remoteTool("create_domain"),
        remoteTool("download_release"),
        remoteTool("update_file"),
      ],
      profile: parsed,
    }).map((tool) => tool.name),
    ["update_file"],
    "mapped tools whose family is absent from the profile must stay hidden while unmapped tools pass through",
  );
});

function collaborationProfile(
  createInviteVisibility: "visible" | "hidden",
  deleteMemberVisibility: "visible" | "hidden" = "visible",
) {
  return {
    version: 1,
    freshness: {
      resolved_at: "2026-01-01T00:00:00.000Z",
      valid_for_ms: 60_000,
      fail_closed_on_expiry: true,
    },
    families: [
      {
        family: "collaboration",
        default_decision: { visibility: "visible", reason_code: "allowed" },
        action_overrides: [
          {
            action: "create_invite",
            decision: {
              visibility: createInviteVisibility,
              reason_code: createInviteVisibility === "visible" ? "allowed" : "role_restriction",
            },
          },
          {
            action: "delete_member",
            decision: {
              visibility: deleteMemberVisibility,
              reason_code: deleteMemberVisibility === "visible" ? "allowed" : "role_restriction",
            },
          },
        ],
      },
    ],
  };
}

describe("filterVeryfrontApiToolDefinitionsByAccessProfile", () => {
  it("gates upsert_project_member and its previous names by the create_invite action", () => {
    const toolDefinitions = [
      remoteTool("create_invite"),
      remoteTool("create_project_invitation"),
      remoteTool("veryfront__create_project_invitation"),
      remoteTool("upsert_project_member"),
      remoteTool("veryfront__upsert_project_member"),
      remoteTool("update_file"),
    ];

    assertEquals(
      filterVeryfrontApiToolDefinitionsByAccessProfile({
        toolDefinitions,
        profile: parseVeryfrontApiToolAccessProfile(collaborationProfile("hidden")),
      }).map((tool) => tool.name),
      ["update_file"],
      "a hidden create_invite action must hide the tool under its current and previous names",
    );
    assertEquals(
      filterVeryfrontApiToolDefinitionsByAccessProfile({
        toolDefinitions,
        profile: parseVeryfrontApiToolAccessProfile(collaborationProfile("visible")),
      }).map((tool) => tool.name),
      [
        "create_invite",
        "create_project_invitation",
        "veryfront__create_project_invitation",
        "upsert_project_member",
        "veryfront__upsert_project_member",
        "update_file",
      ],
    );
  });

  it("gates delete_project_member and its delete_member alias by the delete_member action", () => {
    const toolDefinitions = [
      remoteTool("delete_member"),
      remoteTool("delete_project_member"),
      remoteTool("veryfront__delete_project_member"),
      remoteTool("update_file"),
    ];

    assertEquals(
      filterVeryfrontApiToolDefinitionsByAccessProfile({
        toolDefinitions,
        profile: parseVeryfrontApiToolAccessProfile(collaborationProfile("visible", "hidden")),
      }).map((tool) => tool.name),
      ["update_file"],
      "a hidden delete_member action must hide the canonical member removal tool as well as the alias",
    );
    assertEquals(
      filterVeryfrontApiToolDefinitionsByAccessProfile({
        toolDefinitions,
        profile: parseVeryfrontApiToolAccessProfile(collaborationProfile("visible", "visible")),
      }).map((tool) => tool.name),
      [
        "delete_member",
        "delete_project_member",
        "veryfront__delete_project_member",
        "update_file",
      ],
    );
  });

  it("hides delete_project_member when the profile cannot be resolved in closed mode", () => {
    assertEquals(
      filterVeryfrontApiToolDefinitionsByAccessProfile({
        toolDefinitions: [remoteTool("delete_project_member"), remoteTool("update_file")],
        profile: null,
        mode: "closed",
      }).map((tool) => tool.name),
      ["update_file"],
    );
  });
});

Deno.test("filterVeryfrontApiToolDefinitionsWithAccessProfile fails closed for mapped tools when the profile is stale", async () => {
  const source = {
    id: "veryfront-mcp",
    listTools: () => Promise.resolve([]),
    executeTool: () =>
      Promise.resolve(profile({
        createServerVisibility: "visible",
        deleteServerVisibility: "visible",
        resolvedAt: "2026-01-01T00:00:00.000Z",
        validForMs: 1,
      })),
  };

  assertEquals(
    (await filterVeryfrontApiToolDefinitionsWithAccessProfile({
      source,
      projectId: "project-1",
      nowMs: Date.parse("2026-01-01T00:00:01.000Z"),
      toolDefinitions: [
        remoteTool("create_server"),
        remoteTool("delete_server"),
        remoteTool("update_file"),
      ],
    })).map((tool) => tool.name),
    ["update_file"],
  );
});

Deno.test("resolveVeryfrontApiToolAccessProfileToolName prefers the operation's published spelling", () => {
  assertEquals(
    resolveVeryfrontApiToolAccessProfileToolName([
      remoteTool("veryfront__update_file"),
      remoteTool("get_tool_access_profile"),
    ]),
    "get_tool_access_profile",
  );
  assertEquals(
    resolveVeryfrontApiToolAccessProfileToolName([
      remoteTool("get_tool_access_profile"),
      remoteTool("veryfront__get_tool_access_profile"),
    ]),
    "veryfront__get_tool_access_profile",
  );
  assertEquals(
    resolveVeryfrontApiToolAccessProfileToolName([remoteTool("veryfront__update_file")]),
    "veryfront__get_tool_access_profile",
  );
  assertEquals(
    resolveVeryfrontApiToolAccessProfileToolName([remoteTool("update_file")]),
    "get_tool_access_profile",
  );
});

Deno.test("access-profile discovery does not borrow a tool approval gate", async () => {
  const starts = createApprovedToolStarts(() => {
    throw new Error("discovery needs no start confirmation");
  });
  const requestToolApproval = starts.gate(() => {
    throw new Error("discovery needs no approval");
  });
  const abortSignal = new AbortController().signal;
  const context = {
    projectId: "project-1",
    authToken: "fixture-token",
    abortSignal,
    requestToolApproval,
  };
  let received: ToolExecutionContext | undefined;
  const source = wrapRemoteToolSourceWithMcpPolicy({
    id: "profile",
    listTools: () => Promise.resolve([]),
    executeTool: (_name, _args, nextContext) => {
      received = nextContext;
      return Promise.resolve(profile({
        createServerVisibility: "visible",
        deleteServerVisibility: "hidden",
        resolvedAt: new Date().toISOString(),
      }));
    },
  }, { allow: ["veryfront__get_tool_access_profile"] });
  const visible = await starts.run(() =>
    filterVeryfrontApiToolDefinitionsWithAccessProfile({
      source,
      projectId: "project-1",
      toolDefinitions: [remoteTool("create_server"), remoteTool("delete_server")],
      context,
    })
  );
  assertEquals(visible.map(({ name }) => name), ["create_server"]);
  assertEquals(received, { projectId: "project-1", authToken: "fixture-token", abortSignal });
  assertEquals(context.requestToolApproval, requestToolApproval);
});

describe("createCachedVeryfrontApiToolVisibility", () => {
  it("preserves discovery dispatch preparation when removing an approval gate", async () => {
    const starts = createApprovedToolStarts(() => {
      throw new Error("no tool start");
    });
    const context = {
      requestToolApproval: starts.gate(() => {
        throw new Error("no tool approval");
      }),
    };
    const response = Promise.withResolvers<unknown>();
    const events: string[] = [];
    const source: RemoteToolSource = {
      id: "profile",
      listTools: () => Promise.resolve([]),
      executeTool: (_name, _args, nextContext) => {
        assertEquals(nextContext?.requestToolApproval, undefined);
        const dispatched = remoteMcpDispatchObserver(nextContext);
        assertEquals(typeof dispatched, "function");
        events.push("dispatched");
        dispatched!();
        return response.promise;
      },
    };
    const visible = await createCachedVeryfrontApiToolVisibility()({
      source,
      projectId: "project-1",
      context,
    }, () => {
      events.push("prepared");
      response.resolve(profile({
        createServerVisibility: "visible",
        deleteServerVisibility: "hidden",
        resolvedAt: new Date().toISOString(),
      }));
    });
    assertEquals(visible("create_server"), true);
    assertEquals(events, ["dispatched", "prepared"]);
    assertEquals(typeof context.requestToolApproval, "function");
  });

  function createFilter() {
    const visibility = createCachedVeryfrontApiToolVisibility();
    return async (
      input: Parameters<typeof visibility>[0] & { toolDefinitions: ToolDefinition[] },
    ) => {
      const visible = await visibility(input);
      return input.toolDefinitions.filter(({ name }) => visible(name));
    };
  }

  function profileSource(input: {
    onFetch?: (context: ToolExecutionContext | undefined) => Promise<void>;
    fail?: () => boolean;
  } = {}) {
    let fetches = 0;
    const source: RemoteToolSource = {
      id: "veryfront-mcp",
      listTools: async () => [],
      async executeTool(_name, _args, context) {
        fetches++;
        await input.onFetch?.(context);
        if (input.fail?.()) throw new Error("profile unavailable");
        return profile({
          createServerVisibility: "visible",
          deleteServerVisibility: "hidden",
          resolvedAt: new Date().toISOString(),
        });
      },
    };
    return { source, fetches: () => fetches };
  }

  const tools = [remoteTool("create_server"), remoteTool("delete_server"), remoteTool("get_file")];
  const names = (definitions: ToolDefinition[]) => definitions.map(({ name }) => name);

  it("reuses a fresh profile for the same scope and refetches for another project", async () => {
    const { source, fetches } = profileSource();
    const filter = createFilter();
    const list = (projectId: string) =>
      filter({ source, toolDefinitions: tools, projectId, context: { authToken: "a" } });

    assertEquals(names(await list("project-1")), ["create_server", "get_file"]);
    assertEquals(names(await list("project-1")), ["create_server", "get_file"]);
    assertEquals(fetches(), 1);
    await list("project-2");
    assertEquals(fetches(), 2);
  });

  it("shares a prefetched profile only with the same scope and operation name", async () => {
    const requested: string[] = [];
    const response = Promise.withResolvers<void>();
    const { source, fetches } = profileSource({ onFetch: () => response.promise });
    const tracked: RemoteToolSource = {
      ...source,
      executeTool: (name, args, context) => {
        requested.push(name);
        return source.executeTool(name, args, context);
      },
    };
    const visibility = createCachedVeryfrontApiToolVisibility();
    const input = {
      source: tracked,
      projectId: "project-1",
      context: { authToken: "a" },
      profileToolName: "veryfront__get_tool_access_profile",
    };

    visibility.prefetch(input);
    visibility.prefetch(input);
    assertEquals(fetches(), 1);
    const shared = visibility(input);
    response.resolve();
    assertEquals((await shared)("create_server"), true);
    visibility.prefetch(input);
    assertEquals(fetches(), 1);

    const legacy = await visibility({ ...input, profileToolName: "get_tool_access_profile" });
    assertEquals(legacy("create_server"), true);
    assertEquals(requested, [
      "veryfront__get_tool_access_profile",
      "get_tool_access_profile",
    ]);
  });

  it("fails a listing closed on a failed prefetch without fetching again", async () => {
    let failing = true;
    const { source, fetches } = profileSource({ fail: () => failing });
    const visibility = createCachedVeryfrontApiToolVisibility();
    const input = { source, projectId: "project-1", context: { authToken: "a" } };

    await visibility.prefetch(input).settled;
    assertEquals((await visibility(input))("create_server"), false);
    assertEquals(fetches(), 1);
    failing = false;
    assertEquals((await visibility(input))("create_server"), true);
    assertEquals(fetches(), 2);
  });

  it("refreshes a cached profile that expires during catalog validation", async () => {
    const { source, fetches } = profileSource();
    const visibility = createCachedVeryfrontApiToolVisibility();
    const input = { source, projectId: "project-1", context: {}, nowMs: Date.now() };
    await visibility(input);
    const visible = await visibility(input, () => {
      input.nowMs += 120_000;
    });
    assertEquals(fetches(), 2);
    assertEquals(visible("create_server"), false);
  });

  it("fails closed on a failed fetch and fetches again next time", async () => {
    let failing = true;
    const { source, fetches } = profileSource({ fail: () => failing });
    const filter = createFilter();
    const list = () => filter({ source, toolDefinitions: tools, projectId: "project-1" });

    assertEquals(names(await list()), ["get_file"]);
    failing = false;
    assertEquals(names(await list()), ["create_server", "get_file"]);
    assertEquals(fetches(), 2);
  });

  it("fetches again for a waiting caller when the caller that started the fetch is cancelled", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => release = resolve);
    const { source, fetches } = profileSource({
      onFetch: async (context) => {
        if (fetches() === 1) await gate;
        context?.signal?.throwIfAborted();
      },
    });
    const filter = createFilter();
    const controller = new AbortController();
    const cancelled = filter({
      source,
      toolDefinitions: tools,
      projectId: "project-1",
      context: { signal: controller.signal },
    });
    const waiting = filter({ source, toolDefinitions: tools, projectId: "project-1" });
    controller.abort(new Error("step cancelled"));
    release();

    await cancelled;
    assertEquals(names(await waiting), ["create_server", "get_file"]);
    assertEquals(fetches(), 2);
  });
});
