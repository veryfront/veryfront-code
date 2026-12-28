import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type RunsResponseIssue, validateRunsResponse } from "./validate.ts";

const PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const RUN_ID = "00000000-0000-4000-8000-000000000002";
const USER_ID = "00000000-0000-4000-8000-000000000003";

/** A completed run with representative staging response fields, including its runtime completion time. */
function stagingRun(): Record<string, unknown> {
  return {
    id: RUN_ID,
    run_id: RUN_ID,
    status: "completed",
    project_id: PROJECT_ID,
    target: {
      type: "agent",
      agent_kind: "project",
      name: "Example agent",
      id: "example-agent",
    },
    input: { message: "Example input." },
    output: { text: "Example output" },
    created_at: "2026-12-28T03:14:29.594Z",
    updated_at: "2026-12-28T03:14:41.378Z",
    started_at: "2026-12-28T03:14:32.463Z",
    finished_at: "2026-12-28T03:14:41.295Z",
    runtime_completed_at: "2026-12-28T03:14:40.974Z",
    execution: {
      id: "00000000-0000-4000-8000-000000000004",
      runtime_instance: {
        id: "00000000-0000-4000-8000-000000000005",
        name: "example-runtime",
        mode: "service",
      },
      runtime: { type: "main_branch" },
      duration_ms: 8832,
      tool_error_count: 0,
    },
    input_message: null,
    output_message: null,
    trigger: { type: "user", id: USER_ID },
    usage: {
      funding: "managed",
      tokens: { input: 1296, output: 7, cache: { read: 0, write: 0 }, reasoning: 0, total: 1303 },
      cost: {
        currency: "EUR",
        status: "estimated",
        provider: "0.00128396",
        platform: "0.00237634",
        total: "0.0036603",
        credits: "0.036603",
      },
      model_calls: 1,
      capture_status: "complete",
    },
    schemas: { input: null, output: null },
  };
}

/** A tool approval with representative staging response fields, with the server's `can_respond`. */
function stagingApproval(): Record<string, unknown> {
  return {
    input_request_id: "00000000-0000-4000-8000-000000000006",
    project_id: PROJECT_ID,
    run_id: "00000000-0000-4000-8000-000000000007",
    kind: "form",
    responder_rules: {
      exclude_run_starters: true,
      required_capability: "project.approvals.decide",
      excluded_user_ids: [USER_ID],
    },
    tool_call: { name: "manager-review", arguments: {}, status: "not_run" },
    requested_for: { type: "api_key" },
    delivery: "none",
    title: "Approve manager-review",
    fields: [{
      name: "decision",
      label: "Decision",
      required: true,
      type: "radio",
      options: [{ value: "approve", label: "Approve" }],
    }],
    status: "open",
    requested_responder_type: "human",
    response: null,
    created_at: "2026-12-08T04:37:02.942Z",
    tool_call_id: "manager-review",
    can_respond: true,
    read: false,
    archived: false,
  };
}

function answer(): Record<string, unknown> {
  return {
    response_id: "00000000-0000-4000-8000-000000000008",
    values: { decision: "approve" },
    actor: { type: "user", id: USER_ID },
    created_at: "2026-12-08T04:38:00.000Z",
  };
}

function issuesOf(name: Parameters<typeof validateRunsResponse>[0], value: unknown) {
  const result = validateRunsResponse(name, value);
  return result.ok ? [] : result.issues;
}

function paths(issues: RunsResponseIssue[]): string[] {
  return issues.map((issue) => issue.path);
}

describe("validateRunsResponse", () => {
  it("accepts a staging run with its runtime completion time and runtime instance", () => {
    const result = validateRunsResponse("Run", stagingRun());
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.runtime_completed_at, "2026-12-28T03:14:40.974Z");
    assertEquals(result.value.execution?.runtime_instance?.mode, "service");
  });

  it("accepts a run list page and a metadata-only run", () => {
    const redacted = { ...stagingRun(), input: null, output: null, content_redacted: true };
    const page = { data: [stagingRun(), redacted], page_info: { next: null } };
    assertEquals(issuesOf("ListRunsResponse", page), []);
    assertEquals(paths(issuesOf("Run", { ...redacted, content_redacted: false })), [
      "/content_redacted",
    ]);
  });

  it("allows metadata-only failed runs without failure details", () => {
    const run = {
      ...stagingRun(),
      status: "failed",
      input: null,
      output: null,
      content_redacted: true,
    };
    assertEquals(issuesOf("Run", run), []);
    assertEquals(issuesOf("ListRunsResponse", { data: [run], page_info: { next: null } }), []);
    const { content_redacted: _, ...complete } = run;
    assertEquals(paths(issuesOf("Run", complete)), ["/error"]);
    assertEquals(
      issuesOf("Run", { ...complete, error: { code: "example", message: "Example failure" } }),
      [],
    );
  });

  it("accepts an approval with the server's can_respond and rejects a non-boolean one", () => {
    const result = validateRunsResponse("InputRequest", stagingApproval());
    assertEquals(result.ok && result.value.can_respond, true);
    assertEquals(paths(issuesOf("InputRequest", { ...stagingApproval(), can_respond: "yes" })), [
      "/can_respond",
    ]);
  });

  it("accepts a refused answer and a delegated action on an input request", () => {
    const request = {
      ...stagingApproval(),
      status: "submitted",
      resolved_at: "2026-12-08T04:38:00.000Z",
      response: answer(),
      answer_refused: {
        at: "2026-12-08T04:39:00.000Z",
        message: "amount must be at most 100",
        errors: [{ path: ["amount"], message: "must be at most 100" }],
        superseded_by: "00000000-0000-4000-8000-000000000009",
      },
      delegated_action: {
        capability: "agents.create",
        summary: "Create the agent Support triage in Acme",
        project: { id: PROJECT_ID, name: "Acme" },
        account: null,
        affected_people: [{ id: USER_ID, name: "Ada", change: "gains_access" }],
        affected_people_total: 1,
        details: [{ label: "Agent", value: "Support triage" }],
        cost: null,
        status: "pending",
      },
    };
    const result = validateRunsResponse("InputRequest", request);
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.delegated_action?.capability, "agents.create");
    assertEquals(result.value.answer_refused?.errors?.[0]?.path, ["amount"]);
  });

  it("reports every contract violation with its JSON pointer", () => {
    const run = stagingRun();
    delete run.project_id;
    const issues = issuesOf("Run", {
      ...run,
      id: "not-a-uuid",
      status: "finished",
      created_at: "yesterday",
      runtime_completed_at: 7,
      execution: { runtime_instance: { mode: "service" } },
    });
    // The status variant check reports at the run itself.
    assertEquals(paths(issues).sort(), [
      "",
      "/created_at",
      "/execution/runtime_instance/id",
      "/id",
      "/project_id",
      "/runtime_completed_at",
      "/status",
    ]);
    assertEquals(issuesOf("Run", null), [{ path: "", message: "must be object" }]);
  });

  it("checks variants, bounds and nested items", () => {
    const fields = [{ name: "decision", type: "radio", options: [] }];
    assertEquals(
      paths(issuesOf("InputRequest", { ...stagingApproval(), fields })).includes("/fields/0"),
      true,
    );
    const long = { ...stagingApproval(), title: "x".repeat(2000), fields: [] };
    assertEquals(paths(issuesOf("InputRequest", long)).includes("/title"), true);
    assertEquals(issuesOf("RunWait", { reason: "timer", resume_at: "2099-01-01T00:00:00Z" }), []);
    assertEquals(issuesOf("RunWait", { reason: "sleeping" }).length > 0, true);
  });

  it("accepts a staging stream frame with its span and origin fields", () => {
    const frame = {
      event_id: 123,
      event_type: "AGENT_RUN_REPLAYED_UPLOADS_SEALED",
      payload: { type: "AGENT_RUN_REPLAYED_UPLOADS_SEALED", uploadIds: [] },
      is_error: false,
      created_at: "2026-12-28T03:14:32.624746Z",
      run_id: RUN_ID,
      event_class: "fact",
      span_id: `run:${RUN_ID}`,
      parent_span_id: null,
      turn_id: null,
      origin_event_type: "AGENT_RUN_REPLAYED_UPLOADS_SEALED",
      origin_custom_name: null,
      unrecoverable_fields: [],
    };
    assertEquals(issuesOf("RunStreamFrame", frame), []);
    assertEquals(paths(issuesOf("RunStreamFrame", { ...frame, unknown_field: 1 })), [
      "/unknown_field",
    ]);
  });

  it("checks input request pages and input responses", () => {
    assertEquals(
      issuesOf("ListInputRequestsResponse", {
        data: [stagingApproval()],
        page_info: { next: null },
      }),
      [],
    );
    const response = answer();
    assertEquals(issuesOf("InputResponse", response), []);
    assertEquals(
      paths(issuesOf("InputResponse", { ...response, actor: { type: "unavailable" } })),
      ["/actor"],
    );
  });

  it("rejects inherited schema properties and impossible timestamps", () => {
    assertEquals(
      issuesOf("InputResponse", { ...answer(), values: JSON.parse('{"__proto__":{}}') }).length > 0,
      true,
    );
    for (const resume_at of ["2026-02-30T00:00:00Z", "2026-01-01T24:00:00Z"]) {
      assertEquals(issuesOf("RunWait", { reason: "timer", resume_at }).length > 0, true);
    }
  });

  it("materializes the default required flag for input fields", () => {
    const request = { ...stagingApproval(), fields: [{ name: "answer", type: "text" }] };
    const result = validateRunsResponse("InputRequest", request);
    assertEquals(result.ok && result.value.fields[0]?.required, false);
    const page = validateRunsResponse("ListInputRequestsResponse", {
      data: [request],
      page_info: { next: null },
    });
    assertEquals(page.ok && page.value.data[0]?.fields[0]?.required, false);
  });

  it("checks artifact links in run detail and lists", () => {
    const artifact = {
      artifact_id: "example",
      type: "file",
      media_type: "text/plain",
      size_bytes: 0,
      sha256: "a".repeat(64),
      href: "not a uri",
    };
    const run = { ...stagingRun(), artifacts: [artifact] };
    assertEquals(paths(issuesOf("Run", run)), ["/artifacts/0/href"]);
    assertEquals(paths(issuesOf("ListRunsResponse", { data: [run], page_info: { next: null } })), [
      "/data/0/artifacts/0/href",
    ]);
    assertEquals(
      issuesOf("Run", {
        ...run,
        artifacts: [{ ...artifact, href: "https://example.com/artifact" }],
      }),
      [],
    );
  });

  it("accepts native history pages with redacted and omitted fields", () => {
    const event = {
      event_id: 1,
      event_type: "MODEL_CALL_COMPLETED",
      payload: { type: "MODEL_CALL_COMPLETED" },
      is_error: false,
      created_at: "2026-12-28T03:14:32Z",
      run_id: RUN_ID,
      event_class: "fact",
      span_id: `run:${RUN_ID}`,
      parent_span_id: null,
      turn_id: null,
      origin_event_type: "MODEL_CALL_COMPLETED",
      origin_custom_name: null,
      unrecoverable_fields: [],
    };
    assertEquals(issuesOf("RunEvent", event), []);
    const page = {
      data: [event, { ...event, omitted_fields: ["input"] }],
      page_info: { next: null },
    };
    assertEquals(issuesOf("ListRunEventsResponse", page), []);
    assertEquals(
      issuesOf("ListRunEventsResponse", { ...page, data: [{ ...event, event_id: -1 }] }).length > 0,
      true,
    );
  });

  it("accepts the target history pagination envelope", () => {
    const page = { data: [], page_info: { has_more: false, next_cursor: null } };
    assertEquals(issuesOf("TargetRunEventsResponse", page), []);
    assertEquals(
      issuesOf("TargetRunEventsResponse", { ...page, page_info: { next: null } }).length > 0,
      true,
    );
  });

  it("refuses a schema the contract does not define", () => {
    assertThrows(
      () => validateRunsResponse("Unknown" as "Run", {}),
      Error,
      "Unknown Runs contract schema Unknown",
    );
  });
});
