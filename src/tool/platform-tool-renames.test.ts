import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  currentPlatformToolName,
  isRenamedPlatformToolSwitchedOff,
  RENAMED_PLATFORM_TOOL_NAMES,
  renamedPlatformToolNameCounterpart,
  renamedPlatformToolSpellings,
  reservedRenamedPlatformToolNames,
  resolveCalledPlatformToolName,
  resolveListedPlatformToolName,
  resolveRenamedPlatformSelector,
  resolveRenamedPlatformToolName,
  withRenamedPlatformToolNames,
} from "./platform-tool-renames.ts";

const EXPECTED_PAIRS = [
  ["read_eval_source", "get_eval_source"],
  ["read_external_file_content", "get_external_file_content"],
  ["read_project_resource_source", "get_project_resource_source"],
  ["read_prompt_source", "get_prompt_source"],
  ["read_sandbox_file", "get_sandbox_file"],
  ["read_skill_source", "get_skill_source"],
  ["read_task_source", "get_task_source"],
  ["read_tool_source", "get_tool_source"],
  ["read_workflow_source", "get_workflow_source"],
  ["write_cache_entry", "upsert_cache_entry"],
  ["write_environment_variable", "upsert_environment_variable"],
  ["write_sandbox_files", "upsert_sandbox_files"],
  ["list_project_file_drafts", "list_file_drafts"],
  ["get_project_file_draft", "get_file_draft"],
  ["update_project_file_draft", "upsert_file_draft"],
  ["delete_project_file_draft", "delete_file_draft"],
  ["publish_project_files", "commit_files"],
  ["list_project_logs", "list_logs"],
  ["list_project_alerts", "list_alerts"],
  ["query_project_metrics", "query_metrics"],
  ["list_project_traces", "list_traces"],
  ["get_project_trace", "get_trace"],
  ["list_project_trace_spans", "list_trace_spans"],
  ["get_project_dependency_history", "get_dependency_history"],
  ["resolve_project_dependencies", "resolve_dependencies"],
  ["search_files", "search_file_chunks"],
  ["get_project_collaboration", "get_project_seats"],
  ["run_webhook", "test_webhook"],
  ["check_channel", "test_channel"],
  ["list_knowledge_catalog", "list_knowledge_files"],
  ["list_invitations", "list_owned_project_invitations"],
  ["update_upload_grant", "upsert_upload_grant"],
  ["get_account_agent_audience_people", "list_account_agent_audience_people"],
  ["get_conversation_analytics", "get_account_conversation_analytics"],
  ["list_connected_agents", "list_agent_runtimes"],
  ["list_eval_run_projections", "list_eval_run_summaries"],
  ["list_project_webhook_runs", "list_webhook_runs"],
  ["finalize", "finalize_run"],
  ["heartbeat_sandbox", "create_sandbox_heartbeat"],
  ["list_agent_tool_references", "list_assignable_tools"],
  ["run_eval", "create_eval_run"],
  ["create_credit_checkout", "create_credit_checkout_session"],
  ["get_connection_status", "check_connection_status"],
  ["create_connect_session", "create_connection_session"],
  ["list_trash", "list_trash_items"],
  ["restore_from_trash", "restore_trash_item"],
  ["get_sandbox_readiness", "check_sandbox_readiness"],
  ["get_sandbox_health", "check_sandbox_health"],
  ["get_sandbox_environment", "list_sandbox_environment_variables"],
  ["upsert_child_agent_run", "upsert_child_run"],
  ["list_conversation_child_agent_run_summaries", "list_conversation_child_run_summaries"],
  [
    "list_all_conversation_child_agent_run_summaries",
    "list_all_conversation_child_run_summaries",
  ],
  ["list_schedule_agent_run_summaries", "list_schedule_run_summaries"],
  ["search_project_definitions", "list_project_definitions"],
  ["update_sandbox_lifetime", "update_sandbox"],
  ["list_eval_runs", "list_eval_platform_runs"],
  ["set_account_member_status", "update_account_member_status"],
  ["create_project_invitation", "upsert_project_member"],
  ["delete_account_invitation_access", "revoke_account_invitation_access"],
] as const;

describe("renamed platform tool names", () => {
  it("pins the renamed pairs", () => {
    assertEquals(RENAMED_PLATFORM_TOOL_NAMES, EXPECTED_PAIRS);
  });

  for (const [previous, current] of EXPECTED_PAIRS) {
    it(`resolves ${previous} to ${current} in both spellings`, () => {
      assertEquals(currentPlatformToolName(previous), current);
      assertEquals(currentPlatformToolName(`veryfront__${previous}`), `veryfront__${current}`);
      assertEquals(currentPlatformToolName(current), current);
      assertEquals(currentPlatformToolName(`veryfront__${current}`), `veryfront__${current}`);
      assertEquals(renamedPlatformToolNameCounterpart(previous), current);
      assertEquals(renamedPlatformToolNameCounterpart(current), previous);
      assertEquals(
        renamedPlatformToolNameCounterpart(`veryfront__${current}`),
        `veryfront__${previous}`,
      );
    });
  }

  it("leaves every other name unchanged", () => {
    for (
      const name of [
        "get_file",
        "veryfront__get_file",
        "read_sandbox_files",
        "READ_SANDBOX_FILE",
        "crm__read_sandbox_file",
        "veryfront__crm__read_sandbox_file",
        "veryfront__",
        "",
        "toString",
        "__proto__",
      ]
    ) {
      assertEquals(currentPlatformToolName(name), name);
      assertEquals(renamedPlatformToolNameCounterpart(name), undefined);
    }
  });

  it("adds only the other name of a pair to a list", () => {
    assertEquals(
      withRenamedPlatformToolNames(["read_sandbox_file", "get_file", "veryfront__get_tool_source"]),
      [
        "read_sandbox_file",
        "get_sandbox_file",
        "get_file",
        "veryfront__get_tool_source",
        "veryfront__read_tool_source",
      ],
    );
    assertEquals(withRenamedPlatformToolNames(["get_sandbox_file", "read_sandbox_file"]), [
      "get_sandbox_file",
      "read_sandbox_file",
    ]);
    assertEquals(withRenamedPlatformToolNames([]), []);
  });

  it("resolves a stored name against the names that exist", () => {
    const exists = (names: string[]) => (name: string) => names.includes(name);
    assertEquals(
      resolveRenamedPlatformToolName(
        "veryfront__read_sandbox_file",
        exists(["veryfront__get_sandbox_file"]),
      ),
      "veryfront__get_sandbox_file",
    );
    assertEquals(
      resolveRenamedPlatformToolName(
        "veryfront__read_sandbox_file",
        exists(["veryfront__read_sandbox_file", "veryfront__get_sandbox_file"]),
      ),
      "veryfront__read_sandbox_file",
    );
    assertEquals(
      resolveRenamedPlatformToolName("veryfront__read_sandbox_file", exists(["get_file"])),
      "veryfront__read_sandbox_file",
    );
    assertEquals(resolveRenamedPlatformToolName("get_file", exists(["read_file"])), "get_file");
  });

  it("resolves only a name in the reserved platform namespace to its other name", () => {
    // A bare name may belong to a project tool or to another server.
    for (
      const [stored, other] of [["read_sandbox_file", "get_sandbox_file"], [
        "get_sandbox_file",
        "read_sandbox_file",
      ]]
    ) {
      assertEquals(resolveRenamedPlatformToolName(stored!, (name) => name === other), stored);
    }
  });

  it("reports a renamed tool as switched off under either name in either spelling", () => {
    const names = ["read_sandbox_file", "get_sandbox_file"].flatMap((
      name,
    ) => [name, `veryfront__${name}`]);
    for (const selected of names) {
      for (const off of names) {
        assertEquals(isRenamedPlatformToolSwitchedOff(selected, (name) => name === off), true);
      }
      assertEquals(isRenamedPlatformToolSwitchedOff(selected, () => false), false);
      assertEquals(
        isRenamedPlatformToolSwitchedOff(selected, (name) => name === "read_tool_source"),
        false,
      );
    }
    assertEquals(isRenamedPlatformToolSwitchedOff("get_file", () => true), false);
  });

  it("redirects a call only on a trusted catalog that lists the current name alone", async () => {
    const list = (names: string[]) => () => Promise.resolve(names.map((name) => ({ name })));
    assertEquals(
      await resolveCalledPlatformToolName("read_sandbox_file", true, list(["get_sandbox_file"])),
      "get_sandbox_file",
    );
    assertEquals(
      await resolveCalledPlatformToolName("read_sandbox_file", false, list(["get_sandbox_file"])),
      "read_sandbox_file",
    );
    assertEquals(
      await resolveCalledPlatformToolName(
        "read_sandbox_file",
        true,
        list(["read_sandbox_file", "get_sandbox_file"]),
      ),
      "read_sandbox_file",
    );
    assertEquals(
      await resolveCalledPlatformToolName("read_sandbox_file", true, list(["get_file"])),
      "read_sandbox_file",
    );
    let listings = 0;
    assertEquals(
      await resolveCalledPlatformToolName("get_file", true, () => {
        listings++;
        return Promise.resolve([]);
      }),
      "get_file",
    );
    assertEquals(listings, 0);
  });

  it("lists both reserved names of a pair for either name in either spelling", () => {
    const both = ["veryfront__read_sandbox_file", "veryfront__get_sandbox_file"];
    for (const name of ["read_sandbox_file", "get_sandbox_file", ...both]) {
      assertEquals(reservedRenamedPlatformToolNames(name).sort(), [...both].sort(), name);
    }
    assertEquals(reservedRenamedPlatformToolNames("get_file"), []);
    assertEquals(reservedRenamedPlatformToolNames("veryfront__get_file"), []);
  });

  it("lists every spelling of a pair for any one of them", () => {
    const all = [
      "get_sandbox_file",
      "read_sandbox_file",
      "veryfront__get_sandbox_file",
      "veryfront__read_sandbox_file",
    ];
    for (const name of all) {
      assertEquals(renamedPlatformToolSpellings(name).sort(), all, name);
    }
    assertEquals(renamedPlatformToolSpellings("get_file"), []);
    assertEquals(renamedPlatformToolSpellings("veryfront__get_file"), []);
  });

  it("resolves a dispatched name to the name a trusted catalog lists", async () => {
    const listedBy = (names: string[]) => (name: string) => Promise.resolve(names.includes(name));
    const previous = "veryfront__read_sandbox_file";
    const current = "veryfront__get_sandbox_file";
    // Whichever name the catalog lists is the one dispatched.
    assertEquals(await resolveListedPlatformToolName(previous, listedBy([current])), current);
    assertEquals(await resolveListedPlatformToolName(current, listedBy([previous])), previous);
    assertEquals(
      await resolveListedPlatformToolName(previous, listedBy([previous, current])),
      previous,
    );
    assertEquals(await resolveListedPlatformToolName(previous, listedBy([])), previous);
    // A bare name and a name outside the pairs are never resolved or looked up.
    let lookups = 0;
    const counting = (name: string) => {
      lookups++;
      return Promise.resolve(name === "get_sandbox_file" || name === current);
    };
    assertEquals(
      await resolveListedPlatformToolName("read_sandbox_file", counting),
      "read_sandbox_file",
    );
    assertEquals(
      await resolveListedPlatformToolName("veryfront__get_file", counting),
      "veryfront__get_file",
    );
    assertEquals(lookups, 0);
  });

  it("resolves a selector to the name a local binding carries, else to the current name", () => {
    const previous = "veryfront__read_sandbox_file";
    const current = "veryfront__get_sandbox_file";
    const none = () => false;
    const only = (bound: string) => (name: string) => name === bound;
    assertEquals(resolveRenamedPlatformSelector(previous, none, none), current);
    assertEquals(resolveRenamedPlatformSelector(current, none, none), current);
    // A tool that carries the written name keeps it.
    assertEquals(resolveRenamedPlatformSelector(previous, only(previous), none), previous);
    // A trusted binding under the other name is the tool served.
    assertEquals(resolveRenamedPlatformSelector(current, none, only(previous)), previous);
    assertEquals(resolveRenamedPlatformSelector(previous, none, only(current)), current);
    // Bare names and names outside the pairs stay as written.
    assertEquals(
      resolveRenamedPlatformSelector("read_sandbox_file", none, only("get_sandbox_file")),
      "read_sandbox_file",
    );
    assertEquals(
      resolveRenamedPlatformSelector("veryfront__get_file", none, none),
      "veryfront__get_file",
    );
  });
});
