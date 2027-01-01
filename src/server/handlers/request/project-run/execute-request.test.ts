import "#veryfront/schemas/_test-setup.ts";
import { VeryfrontError } from "#veryfront/errors";
import { ControlPlaneRequestError } from "#veryfront/internal-agents/control-plane-auth.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseExecuteRequest } from "./execute-request.ts";

const body = {
  runId: "run_1",
  projectId: "project_1",
  kind: "workflow",
  target: "workflow:publish",
} as const;

describe("project run execute request", () => {
  it("reads integration operations only from a signed tool target", () => {
    const evalTarget = {
      kind: "tool" as const,
      id: "shout",
      delegatedIntegrationTools: ["github__list_issues"],
    };
    const dispatch = {
      ...body,
      kind: "task",
      target: "task:eval",
      evalTarget,
      config: { delegatedIntegrationTools: ["github__create_issue"] },
    };
    assertEquals(parseExecuteRequest(dispatch, body.runId).evalTarget, evalTarget);
    for (
      const invalid of [{ ...evalTarget, kind: "agent" }, {
        ...evalTarget,
        delegatedIntegrationTools: ["*"],
      }, { ...evalTarget, delegatedIntegrationTools: null }]
    ) {
      assertThrows(
        () => parseExecuteRequest({ ...dispatch, evalTarget: invalid }, body.runId),
        VeryfrontError,
        "Invalid evalTarget",
      );
    }
  });

  it("preserves execution input, options and normalized URL", () => {
    const request = parseExecuteRequest({
      ...body,
      runtimeAgUiEndpoint: "https://example.com",
      runtimeTargetKind: "environment_release",
      runtimeTargetEnvironmentId: "env_1",
      runtimeTargetReleaseId: "release_1",
      deadlineAt: "2099-12-31T23:59:59Z",
      attempt: 2,
      schema_snapshot_protocol: 1,
      workflow_progress_store: "api",
      config: { key: "value" },
      input: [1, null],
    }, body.runId);
    assertEquals(request, {
      ...body,
      runtimeAgUiEndpoint: "https://example.com/",
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "env_1",
      runtimeTargetReleaseId: "release_1",
      runtimeTargetBranchId: undefined,
      runCreatedByUserId: undefined,
      deadlineAt: "2099-12-31T23:59:59Z",
      attempt: 2,
      schema_snapshot_protocol: 1,
      workflow_progress_store: "api",
      config: { key: "value" },
      input: [1, null],
      parentRunId: undefined,
      rootRunId: undefined,
    });
  });

  for (
    const [invalid, detail] of [
      [{ runId: "other" }, "Run id does not match request path"],
      [{ attempt: 0 }, "Invalid attempt"],
      [{ deadlineAt: "2099-02-30T00:00:00Z" }, "Invalid deadlineAt"],
      [{ runtimeAgUiEndpoint: "file:///tmp/file" }, "Invalid runtimeAgUiEndpoint"],
      [{ resume: { type: "unknown" } }, "Invalid resume.type"],
    ] as const
  ) {
    it(`rejects invalid request data: ${detail}`, () => {
      const error = assertThrows(
        () => parseExecuteRequest({ ...body, ...invalid }, body.runId),
        VeryfrontError,
      ) as VeryfrontError;
      assertEquals(error.detail, detail);
    });
  }

  it("accepts a binding only on task:eval and rejects malformed targets", () => {
    const evalTarget = { kind: "agent", id: "shout" };
    const task = { ...body, kind: "task", target: "task:eval" };
    assertEquals(parseExecuteRequest({ ...task, evalTarget }, body.runId).evalTarget, evalTarget);
    assertThrows(() => parseExecuteRequest({ ...body, evalTarget }, body.runId), VeryfrontError);
    for (
      const invalid of [null, "shout", {}, { kind: "task", id: "shout" }, { kind: "tool", id: " " }]
    ) {
      assertThrows(
        () => parseExecuteRequest({ ...task, evalTarget: invalid }, body.runId),
        VeryfrontError,
      );
    }
  });

  it("retains the protocol validation error", () => {
    const error = assertThrows(
      () => parseExecuteRequest({ ...body, schema_snapshot_protocol: 2 }, body.runId),
      ControlPlaneRequestError,
      "Unsupported schema snapshot protocol",
    ) as ControlPlaneRequestError;
    assertEquals(error.status, 400);
  });

  for (
    const resume of [
      {
        type: "approval",
        node_id: "node",
        approved: false,
        approver: "user",
        comment: "",
        data: 0,
      },
      { type: "event", name: "event", payload: null, wait_id: "wait" },
      { type: "deadline", wait_id: "wait" },
      { type: "child_run", wait_id: "wait" },
      { type: "manual" },
    ] as const
  ) {
    it(`preserves ${resume.type} resume data`, () => {
      assertEquals(parseExecuteRequest({ ...body, resume }, body.runId).resume, resume);
    });
  }
});
