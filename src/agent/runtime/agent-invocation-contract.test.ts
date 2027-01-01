import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  buildRuntimeAgentControlPlaneStreamRequestFromInvocation,
  getRuntimeAgentRunInvocationSchema,
  parseRuntimeAgentRunInvocation,
  parseRuntimeAgentRunInvocationOrError,
  type RuntimeAgentControlPlaneStreamRequest,
} from "../index.ts";
import {
  parseRuntimeAgentRunInvocationValue,
  safeParseRuntimeAgentRunInvocationValue,
} from "./agent-invocation-contract.ts";
import {
  getInternalAgentStreamRequestSchema,
  toRuntimeRunAgentInput,
} from "../../internal-agents/schema.ts";
import { DEFAULT_LIMITS } from "#veryfront/security/input-validation/types.ts";

const conversationId = "10000000-1000-4000-8000-100000000001";
const messageId = "10000000-1000-4000-8000-100000000002";
const inputAnchorMessageId = "10000000-1000-4000-8000-100000000003";
const userId = "10000000-1000-4000-8000-100000000004";
const projectId = "10000000-1000-4000-8000-100000000005";
const branchId = "10000000-1000-4000-8000-100000000006";
const environmentId = "10000000-1000-4000-8000-100000000007";

function createInvocation(overrides: Record<string, unknown> = {}) {
  return {
    run: {
      agentServiceId: "1-runtime-provider",
      agentId: "builder",
      conversationId,
      runId: "run_root_1",
      messageId,
      inputAnchorMessageId,
      requestedByUserId: userId,
      project: {
        projectId,
        projectSlug: "demo-project",
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: branchId,
      },
      validatedClaims: {
        subject: userId,
        projectId,
        projectSlug: "demo-project",
        scopes: ["agent:run"],
      },
    },
    messages: [
      { id: "user-message-1", role: "user", parts: [{ type: "text", text: "Hello" }] },
      {
        id: "tool-message-1",
        role: "tool",
        parts: [{ type: "tool_result", output: { ok: true } }],
      },
    ],
    tools: [{
      name: "studio_focus_component",
      description: "Focus the selected component",
      inputSchema: {
        type: "object",
        properties: {
          componentId: { type: "string" },
        },
      },
    }],
    context: [{ type: "text", text: "Current file: app.tsx" }],
    credentials: { authToken: "request-scoped-user-token" },
    agentSource: { type: "branch", branch: "main" },
    forwardedProps: { activeChatId: "chat_123" },
    ...overrides,
  };
}

describe("agent/runtime-agent-invocation-contract", () => {
  it("accepts a canonical invocation without a personal requester or claims", () => {
    const invocation = createInvocation();
    const run = {
      ...invocation.run,
      requestedByUserId: null,
      validatedClaims: undefined,
      eventCursor: {
        canonicalRunId: "30000000-3000-4000-8000-300000000001",
        latestEventId: 0,
        latestExternalEventSequence: 0,
      },
    };
    assertEquals(
      getRuntimeAgentRunInvocationSchema().parse({ ...invocation, run, allowDelegation: false }).run
        .requestedByUserId,
      null,
    );
    assertThrows(() => getRuntimeAgentRunInvocationSchema().parse({ ...invocation, run }));
    for (
      const invalid of [
        { ...run, eventCursor: undefined },
        { ...run, validatedClaims: invocation.run.validatedClaims },
        { ...run, parentRunId: "run_parent" },
      ]
    ) {
      assertThrows(() =>
        getRuntimeAgentRunInvocationSchema().parse({
          ...invocation,
          run: invalid,
          allowDelegation: false,
        })
      );
    }
  });

  it("retains canonical admission cursors and rejects incomplete or unsafe counters", () => {
    const invocation = createInvocation();
    const eventCursor = {
      canonicalRunId: "30000000-3000-4000-8000-300000000001",
      latestEventId: 42,
      latestExternalEventSequence: 17,
    };
    const parsed = getRuntimeAgentRunInvocationSchema().parse({
      ...invocation,
      run: { ...invocation.run, eventCursor },
    });
    assertEquals(parsed.run.eventCursor, eventCursor);
    const initialCursor = { ...eventCursor, latestEventId: 0, latestExternalEventSequence: 0 };
    assertEquals(
      getRuntimeAgentRunInvocationSchema().parse({
        ...invocation,
        run: { ...invocation.run, eventCursor: initialCursor },
      }).run.eventCursor,
      initialCursor,
    );
    for (const latestExternalEventSequence of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      assertThrows(() =>
        getRuntimeAgentRunInvocationSchema().parse({
          ...invocation,
          run: { ...invocation.run, eventCursor: { ...eventCursor, latestExternalEventSequence } },
        })
      );
    }
  });

  it("preserves an exact agent entrypoint through the signed invocation and stream adapter", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      agentEntrypoint: { path: "agents/shared/selected.ts" },
    }));
    assertEquals(parsed.agentEntrypoint, { path: "agents/shared/selected.ts" });
    assertEquals(buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed).agentEntrypoint, {
      path: "agents/shared/selected.ts",
    });
  });

  it("rejects entrypoint traversal, ambiguous separators and extra selector fields", () => {
    for (
      const path of [
        "../agents/selected.ts",
        "agents/../private.ts",
        "agents//selected.ts",
        "agents/./selected.ts",
        "agents/child\\selected.ts",
        "/agents/selected.ts",
        "agents/",
      ]
    ) {
      assertThrows(() =>
        getRuntimeAgentRunInvocationSchema().parse(createInvocation({ agentEntrypoint: { path } }))
      );
    }
    assertThrows(() =>
      getRuntimeAgentRunInvocationSchema().parse(createInvocation({
        agentEntrypoint: { path: "agents/selected.ts", agentId: "another" },
      }))
    );
  });

  it("keeps an exact pending tool invocation in the trusted envelope", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      resumeToolCall: {
        id: `${"x".repeat(128)}:resume-1`,
        name: "outlook__list_messages",
        input: { folder: "inbox", limit: 20 },
      },
    }));

    assertEquals(parsed.resumeToolCall, {
      id: `${"x".repeat(128)}:resume-1`,
      name: "outlook__list_messages",
      input: { folder: "inbox", limit: 20 },
    });
  });

  it("rejects unsupported resume JSON in signed runtime envelopes", () => {
    let deepInput: Record<string, unknown> = { value: null };
    for (let depth = 0; depth < 127; depth++) deepInput = { value: deepInput };
    for (const input of [deepInput, { values: Array.from({ length: 99_995 }, () => null) }]) {
      const parsed = getRuntimeAgentRunInvocationSchema().safeParse(createInvocation({
        resumeToolCall: { id: "call-1:resume-1", name: "outlook__list_messages", input },
      }));
      assertEquals(parsed.success, false);
      if (parsed.success) throw new Error("Expected structural validation failure");
      assertInstanceOf(parsed.error, Error);
      assertStringIncludes(parsed.error.message, "resumeToolCall");
    }
  });

  it("preserves separate execution and immutable source projects", () => {
    const sourceProject = {
      projectId: "20000000-1000-4000-8000-100000000005",
      projectSlug: "source-project",
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: environmentId,
    } as const;
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      sourceProject,
      run: {
        ...createInvocation().run,
        project: { ...createInvocation().run.project, runtimeTargetBranchName: "feature-a" },
      },
      agentSource: { type: "environment", environmentName: "production", releaseId: "release-1" },
      credentials: { authToken: "execution-token", sourceAuthToken: "source-read-token" },
    }));
    const request = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed);
    assertEquals(parsed.run.project.projectId, projectId);
    assertEquals(request.sourceProject, sourceProject);
    assertEquals(request.executionProject?.projectId, projectId);
    assertEquals(request.runtimeTargetEnvironmentId, environmentId);
    assertEquals(request.credentials?.sourceAuthToken, "source-read-token");
  });

  it("rejects shared mutable branch source and missing source credentials", () => {
    const sourceProject = {
      projectId: "20000000-1000-4000-8000-100000000005",
      projectSlug: "source-project",
      runtimeTargetKind: "main_branch",
    };
    assertThrows(() =>
      getRuntimeAgentRunInvocationSchema().parse(createInvocation({ sourceProject }))
    );
    assertThrows(() =>
      getRuntimeAgentRunInvocationSchema().parse(createInvocation({
        sourceProject,
        agentSource: { type: "release", releaseId: "release-1" },
      }))
    );
  });

  it("rejects shared execution with unresolved consuming target names", () => {
    for (
      const target of [
        {},
        { runtimeTargetKind: "main_branch" },
        { runtimeTargetKind: "preview_branch", runtimeTargetBranchId: branchId },
        { runtimeTargetKind: "environment", runtimeTargetEnvironmentId: environmentId },
      ]
    ) {
      const invocation = createInvocation();
      assertThrows(() =>
        getRuntimeAgentRunInvocationSchema().parse({
          ...invocation,
          run: {
            ...invocation.run,
            project: { projectId, projectSlug: "demo-project", ...target },
          },
          sourceProject: {
            projectId: "20000000-1000-4000-8000-100000000005",
            projectSlug: "source",
            runtimeTargetKind: "main_branch",
          },
          agentSource: { type: "release", releaseId: "release-1" },
          credentials: { authToken: "execution-token", sourceAuthToken: "source-read-token" },
        })
      );
    }
  });

  it("preserves a consuming project's nonstandard default branch for shared execution", () => {
    const invocation = createInvocation();
    const parsed = getRuntimeAgentRunInvocationSchema().parse({
      ...invocation,
      run: {
        ...invocation.run,
        project: {
          projectId,
          projectSlug: "demo-project",
          runtimeTargetKind: "main_branch",
          runtimeTargetBranchName: "trunk",
        },
      },
      sourceProject: {
        projectId: "20000000-1000-4000-8000-100000000005",
        projectSlug: "source",
        runtimeTargetKind: "main_branch",
      },
      agentSource: { type: "release", releaseId: "release-1" },
      credentials: { authToken: "execution-token", sourceAuthToken: "source-read-token" },
    });
    assertEquals(
      buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed).executionProject
        ?.runtimeTargetBranchName,
      "trunk",
    );
  });

  it("keeps the legacy control-plane request shape source-compatible", () => {
    const request: RuntimeAgentControlPlaneStreamRequest = {
      agentId: "builder",
      threadId: conversationId,
      runId: "run_legacy_1",
      messages: [],
      tools: [],
      context: [],
      runtimeTargetKind: "main_branch",
      agentSource: { type: "branch", branch: "main" },
    };

    assertEquals(request.messageId, undefined);
  });

  it("exports the control-plane runtime agent invocation schema from veryfront/agent", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation());

    assertEquals(parsed.run.agentServiceId, "1-runtime-provider");
    assertEquals(parsed.run.project.runtimeTargetKind, "preview_branch");
    assertEquals(parsed.run.validatedClaims?.scopes, ["agent:run"]);
    assertEquals(parsed.messages.length, 2);
    assertEquals(parsed.tools[0]?.name, "studio_focus_component");
    assertEquals(parsed.credentials?.authToken, "request-scoped-user-token");
    assertEquals(parsed.credentials?.inferenceAuthToken, undefined);
  });

  it("accepts a separate bounded inference credential without changing legacy calls", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      credentials: {
        authToken: "request-scoped-user-token",
        inferenceAuthToken: "run-scoped-inference-token",
      },
    }));
    const request = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed);

    assertEquals(parsed.credentials?.inferenceAuthToken, "run-scoped-inference-token");
    assertEquals(request.credentials?.authToken, "request-scoped-user-token");
    assertEquals(request.credentials?.inferenceAuthToken, "run-scoped-inference-token");
  });

  it("bounds runtime credentials by UTF-8 bytes", () => {
    const exactByteLimit = "x".repeat(16_384);
    const overByteLimit = "x".repeat(16_385);
    const legacyOverByteLimit = "é".repeat(8_193);

    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      credentials: {
        authToken: exactByteLimit,
        inferenceAuthToken: exactByteLimit,
      },
    }));
    assertEquals(parsed.credentials?.authToken, exactByteLimit);
    assertEquals(parsed.credentials?.inferenceAuthToken, exactByteLimit);

    const legacyParsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      credentials: { authToken: legacyOverByteLimit },
    }));
    assertEquals(legacyParsed.credentials?.authToken, legacyOverByteLimit);

    assertThrows(
      () =>
        getRuntimeAgentRunInvocationSchema().parse(createInvocation({
          credentials: {
            authToken: "request-scoped-user-token",
            inferenceAuthToken: "é",
          },
        })),
      Error,
      "visible ASCII",
    );

    assertThrows(() =>
      getRuntimeAgentRunInvocationSchema().parse(createInvocation({
        credentials: {
          authToken: "request-scoped-user-token",
          inferenceAuthToken: overByteLimit,
        },
      }))
    );
  });

  it("reaches the schema result for each credential and returns the given values", () => {
    const credentials = {
      authToken: "é€ 😀\ud800".repeat(1_000),
      inferenceAuthToken: "run-scoped-inference-token",
      sourceAuthToken: "source-scoped-token",
    };
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({ credentials }));
    assertEquals(parsed.credentials, credentials);

    const invalid = [
      "é",
      "has space",
      "",
      "\u0001",
      "\ud800",
      "x".repeat(16_385),
      "é".repeat(8_193),
      "€".repeat(5_462),
      "😀".repeat(4_097),
      7,
    ];
    for (const inferenceAuthToken of invalid) {
      const invocation = createInvocation({
        credentials: { authToken: "request-scoped-user-token", inferenceAuthToken },
      });
      const expected = getRuntimeAgentRunInvocationSchema().safeParse(invocation);
      const actual = safeParseRuntimeAgentRunInvocationValue(invocation);

      assertEquals(expected.success, false);
      assertEquals(actual.success, false);
      if (expected.success || actual.success) continue;
      assertEquals(actual.issues, expected.issues);
    }
  });

  it("parses a copy and leaves the given value unchanged", () => {
    const shared = { role: "user", content: "shared" };
    const cyclic: Record<string, unknown> = { role: "user" };
    cyclic.self = cyclic;
    const invocation = createInvocation({
      credentials: { authToken: "request-scoped-user-token" },
      messages: [shared, shared, cyclic],
    });
    const givenCredentials = invocation.credentials;

    const parsed = parseRuntimeAgentRunInvocationValue(invocation);
    const messages = parsed.messages as Record<string, unknown>[];

    assertStrictEquals(invocation.credentials, givenCredentials);
    assertEquals(invocation.credentials, { authToken: "request-scoped-user-token" });
    assertEquals(messages[0], shared);
    assertEquals(messages[0] === shared, false);
    assertStrictEquals(messages[0], messages[1]);
    assertStrictEquals(messages[2]?.self, messages[2]);
  });

  it("preserves explicit delegation denial across the control-plane transform", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      allowDelegation: false,
    }));
    const request = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed);

    assertEquals(parsed.allowDelegation, false);
    assertEquals(request.allowDelegation, false);
  });

  it("preserves durable task identity across the control-plane transform", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      taskId: "issue-27-veryfront-studio-agent-implementation",
    }));
    const request = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed);

    assertEquals(parsed.taskId, "issue-27-veryfront-studio-agent-implementation");
    assertEquals(request.taskId, "issue-27-veryfront-studio-agent-implementation");
  });

  it("rejects malformed durable task identity at the runtime boundary", () => {
    assertThrows(
      () => getRuntimeAgentRunInvocationSchema().parse(createInvocation({ taskId: "issue 27" })),
      Error,
      "taskId",
    );
  });

  it("accepts main branch runtime targets without branch or environment selectors", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      run: {
        agentServiceId: "1-runtime-provider",
        agentId: "builder",
        conversationId,
        runId: "run_root_1",
        messageId,
        inputAnchorMessageId,
        requestedByUserId: userId,
        project: {
          projectId,
          projectSlug: "demo-project",
          runtimeTargetKind: "main_branch",
        },
        validatedClaims: {
          subject: userId,
          projectId,
          projectSlug: "demo-project",
          scopes: ["agent:run"],
        },
      },
    }));

    assertEquals(parsed.run.project.runtimeTargetKind, "main_branch");
    const nonMainDefault = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      agentSource: { type: "branch", branch: "trunk" },
    }));
    assertEquals(nonMainDefault.agentSource, { type: "branch", branch: "trunk" });
    assertThrows(() =>
      getRuntimeAgentRunInvocationSchema().parse(createInvocation({
        run: {
          agentServiceId: "1-runtime-provider",
          agentId: "builder",
          conversationId,
          runId: "run_root_1",
          messageId,
          inputAnchorMessageId,
          requestedByUserId: userId,
          project: {
            projectId,
            projectSlug: "demo-project",
            runtimeTargetKind: "main_branch",
            runtimeTargetBranchId: branchId,
          },
        },
      }))
    );
  });

  it("requires an immutable release for environment agent sources", () => {
    const unpinned = createInvocation({
      run: {
        ...createInvocation().run,
        project: {
          projectId,
          projectSlug: "demo-project",
          runtimeTargetKind: "environment",
          runtimeTargetEnvironmentId: environmentId,
        },
      },
      agentSource: {
        type: "environment",
        environmentName: "Production",
      },
    });
    assertThrows(
      () => getRuntimeAgentRunInvocationSchema().parse(unpinned),
      Error,
      "releaseId",
      "environment agent sources must be pinned to an immutable release",
    );
    const unpinnedResult = getRuntimeAgentRunInvocationSchema().safeParse(unpinned);
    assertEquals(
      unpinnedResult.success ? [] : unpinnedResult.issues.map((issue) => issue.path),
      [["agentSource", "releaseId"]],
      "the only rejection must be the missing releaseId, not the target binding rule",
    );

    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      run: {
        ...createInvocation().run,
        project: {
          projectId,
          projectSlug: "demo-project",
          runtimeTargetKind: "environment",
          runtimeTargetEnvironmentId: environmentId,
        },
      },
      agentSource: {
        type: "environment",
        environmentName: "Production",
        releaseId: "release-1",
      },
    }));

    assertEquals(parsed.agentSource, {
      type: "environment",
      environmentName: "Production",
      releaseId: "release-1",
    });
  });

  it("keeps source selection independent of the execution target", () => {
    for (
      const project of [
        { runtimeTargetKind: "main_branch", sourceTargetEnvironmentId: environmentId },
        {
          runtimeTargetKind: "preview_branch",
          runtimeTargetBranchId: branchId,
          sourceTargetEnvironmentId: environmentId,
        },
      ]
    ) {
      const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
        run: {
          ...createInvocation().run,
          project: { projectId, projectSlug: "demo-project", ...project },
        },
        agentSource: { type: "environment", environmentName: "staging", releaseId: "release-1" },
      }));
      assertEquals(parsed.run.project.sourceTargetEnvironmentId, environmentId);
      assertEquals(
        buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed).sourceTargetEnvironmentId,
        environmentId,
      );
    }
    for (
      const project of [
        { runtimeTargetKind: "preview_branch", runtimeTargetBranchId: branchId },
        { runtimeTargetKind: "environment", runtimeTargetEnvironmentId: environmentId },
      ]
    ) {
      const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
        run: {
          ...createInvocation().run,
          project: { projectId, projectSlug: "demo-project", ...project },
        },
        agentSource: { type: "release", releaseId: "release-1" },
      }));
      assertEquals(parsed.agentSource, { type: "release", releaseId: "release-1" });
    }
  });

  it("requires an explicit branch source selector on an environment execution", () => {
    const invocation = createInvocation({
      run: {
        ...createInvocation().run,
        project: {
          projectId,
          projectSlug: "demo-project",
          runtimeTargetKind: "environment",
          runtimeTargetEnvironmentId: environmentId,
        },
      },
      agentSource: { type: "branch", branch: "feature/source" },
    });
    assertThrows(() => getRuntimeAgentRunInvocationSchema().parse(invocation));
    assertEquals(
      getRuntimeAgentRunInvocationSchema().parse({
        ...invocation,
        run: {
          ...invocation.run,
          project: { ...invocation.run.project, sourceTargetBranchId: null },
        },
      }).run.project.sourceTargetBranchId,
      null,
    );
  });

  it("rejects an environment source without its own or legacy environment ID", () => {
    assertThrows(
      () =>
        getRuntimeAgentRunInvocationSchema().parse(createInvocation({
          run: {
            ...createInvocation().run,
            project: { projectId, projectSlug: "demo-project", runtimeTargetKind: "main_branch" },
          },
          agentSource: { type: "environment", environmentName: "staging", releaseId: "release-1" },
        })),
      Error,
      "environment source requires its source environment identifier",
    );
  });

  it("accepts a release agent source on a main-branch runtime target", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      run: {
        ...createInvocation().run,
        project: { projectId, projectSlug: "demo-project" },
      },
      agentSource: { type: "release", releaseId: "release-1" },
    }));

    assertEquals(
      parsed.agentSource,
      { type: "release", releaseId: "release-1" },
      "a release source must bind to a main-branch target",
    );
    const request = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed);
    assertEquals(
      request.agentSource,
      { type: "release", releaseId: "release-1" },
      "the release source must reach the control-plane request unchanged",
    );
  });

  it("requires an exact source for every runtime invocation", () => {
    const result = getRuntimeAgentRunInvocationSchema().safeParse(
      createInvocation({ agentSource: undefined }),
    );
    assertEquals(
      result.success,
      false,
      "an invocation without an agentSource must be rejected by validation",
    );
    assertEquals(
      result.success
        ? false
        : result.issues.some((issue) =>
          issue.path.join(".") === "agentSource" && issue.code === "invalid_type"
        ),
      true,
      "a missing agentSource must surface as an invalid_type issue on agentSource, not a refinement crash",
    );
  });

  it("enforces child-run lineage before invoking a runtime agent service", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      run: {
        agentServiceId: "veryfront-platform-agent",
        agentId: "builder",
        conversationId,
        runId: "run_child_1",
        messageId,
        inputAnchorMessageId,
        requestedByUserId: userId,
        project: {
          projectId,
          projectSlug: "demo-project",
        },
        parentRunId: "run_root_1",
        spawnedFromToolCallId: "tool_1",
      },
    }));

    assertEquals(parsed.run.parentRunId, "run_root_1");

    assertThrows(() =>
      getRuntimeAgentRunInvocationSchema().parse(createInvocation({
        run: {
          agentServiceId: "veryfront-platform-agent",
          agentId: "builder",
          conversationId,
          runId: "run_root_1",
          messageId,
          inputAnchorMessageId,
          requestedByUserId: userId,
          project: {
            projectId,
            projectSlug: "demo-project",
          },
          parentRunId: "run_root_1",
        },
      }))
    );

    assertThrows(() =>
      getRuntimeAgentRunInvocationSchema().parse(createInvocation({
        run: {
          agentServiceId: "veryfront-platform-agent",
          agentId: "builder",
          conversationId,
          runId: "run_child_1",
          messageId,
          inputAnchorMessageId,
          requestedByUserId: userId,
          project: {
            projectId,
            projectSlug: "demo-project",
          },
          spawnedFromToolCallId: "tool_1",
        },
      }))
    );
  });

  it("rejects project claims that do not match the selected project context", () => {
    assertThrows(() =>
      getRuntimeAgentRunInvocationSchema().parse(createInvocation({
        run: {
          agentServiceId: "veryfront-platform-agent",
          agentId: "builder",
          conversationId,
          runId: "run_root_1",
          messageId,
          inputAnchorMessageId,
          requestedByUserId: userId,
          project: {
            projectId,
            projectSlug: "demo-project",
          },
          validatedClaims: {
            subject: userId,
            projectId: "10000000-1000-4000-8000-100000000007",
          },
        },
      }))
    );
  });

  it("builds the control-plane stream request from a runtime invocation", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      run: {
        agentServiceId: "veryfront-platform-agent",
        agentId: "builder",
        conversationId,
        runId: "run_child_1",
        messageId,
        inputAnchorMessageId,
        requestedByUserId: userId,
        project: {
          projectId,
          projectSlug: "demo-project",
          runtimeTargetKind: "preview_branch",
          runtimeTargetBranchId: branchId,
        },
        parentRunId: "run_root_1",
      },
    }));

    const request = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed);

    assertEquals(request, {
      agentId: "builder",
      threadId: conversationId,
      runId: "run_child_1",
      messageId,
      parentRunId: "run_root_1",
      messages: parsed.messages,
      tools: parsed.tools,
      context: parsed.context,
      runtimeTargetKind: "preview_branch",
      runtimeTargetEnvironmentId: null,
      runtimeTargetBranchId: branchId,
      credentials: parsed.credentials,
      agentSource: parsed.agentSource,
      forwardedProps: parsed.forwardedProps,
    });
  });

  it("preserves the verified target environment on control-plane stream requests", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      run: {
        agentServiceId: "veryfront-platform-agent",
        agentId: "builder",
        conversationId,
        runId: "run_root_1",
        messageId,
        inputAnchorMessageId,
        requestedByUserId: userId,
        project: {
          projectId,
          projectSlug: "demo-project",
          runtimeTargetKind: "environment",
          runtimeTargetEnvironmentId: environmentId,
        },
      },
      agentSource: {
        type: "environment",
        environmentName: "Production",
        releaseId: "release-1",
      },
    }));

    const request = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed);

    assertEquals(request.runtimeTargetEnvironmentId, environmentId);
    assertEquals(request.runtimeTargetBranchId, null);
  });

  it("preserves the selected project agent config on control-plane stream requests", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().parse(createInvocation({
      agentConfig: {
        id: "builder",
        name: "Builder",
        description: "Builds with project skills.",
        instructions: "Use project skills.",
        skills: ["support-triage"],
        tools: ["search_knowledge", "get_file"],
      },
    }));

    const request = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed);

    assertEquals(request.agentConfig, {
      id: "builder",
      name: "Builder",
      description: "Builds with project skills.",
      instructions: "Use project skills.",
      skills: ["support-triage"],
      tools: ["search_knowledge", "get_file"],
    });
  });

  it("maps an authored deny-all agent config to an empty selector with a provider-only allowlist", () => {
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: {
        id: "builder",
        name: "Builder",
        description: "Runs without host tools.",
        instructions: "Answer directly.",
        skills: ["support-triage"],
        tools: false,
        providerTools: ["web_search", "code_execution"],
        bootstrapTools: ["load_skill"],
        optionalBootstrapTools: ["create_file"],
        bootstrapSkill: "support-triage",
      },
      forwardedProps: {
        activeChatId: "chat_123",
        runtimeOverrides: { allowedTools: ["studio_focus_component", "web_search"] },
      },
    }));

    assertEquals(parsed.agentConfig?.tools, []);
    assertEquals(parsed.agentConfig?.providerTools, ["web_search", "code_execution"]);
    assertEquals(parsed.agentConfig?.skills, []);
    assertEquals(parsed.agentConfig?.bootstrapTools, undefined);
    assertEquals(parsed.agentConfig?.optionalBootstrapTools, undefined);
    assertEquals(parsed.agentConfig?.bootstrapSkill, undefined);
    assertEquals(parsed.forwardedProps, {
      activeChatId: "chat_123",
      runtimeOverrides: { allowedTools: ["web_search"], toolAllowlist: ["web_search"] },
    });
  });

  it("gives a deny-all agent without provider tools an explicit empty allowlist", () => {
    const parsed = safeParseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: {
        id: "builder",
        name: "Builder",
        description: "Runs without host tools.",
        instructions: "Answer directly.",
        tools: false,
      },
      forwardedProps: undefined,
    }));

    assertEquals(parsed.success, true);
    if (!parsed.success) return;
    assertEquals(parsed.data.agentConfig?.tools, []);
    assertEquals(parsed.data.forwardedProps, {
      runtimeOverrides: { allowedTools: [], toolAllowlist: [] },
    });
  });

  it("rejects a raw deny-all selector in the exported invocation schema", () => {
    const parsed = getRuntimeAgentRunInvocationSchema().safeParse(createInvocation({
      agentConfig: {
        id: "builder",
        name: "Builder",
        description: "Runs without host tools.",
        instructions: "Answer directly.",
        tools: false,
        mcpServers: [{ kind: "veryfront-api" }],
        toolResultContext: true,
      },
      forwardedProps: undefined,
    }));

    assertEquals(parsed.success, false);
    if (parsed.success) return;
    assertStringIncludes(String(parsed.error), "parseRuntimeAgentRunInvocationValue");
  });

  function denyAllConfig(extra: Record<string, unknown> = {}) {
    return {
      id: "builder",
      name: "Builder",
      description: "Runs without host tools.",
      instructions: "Answer directly.",
      tools: false,
      ...extra,
    };
  }

  it("fails closed when a deny-all allowlist would exceed the override limit", () => {
    const providerTools = Array.from({ length: 101 }, (_, index) => `provider_tool_${index}`);
    const invocation = createInvocation({
      agentConfig: denyAllConfig({ providerTools }),
      forwardedProps: undefined,
    });

    const parsed = safeParseRuntimeAgentRunInvocationValue(invocation);
    assertEquals(parsed.success, false);
    const error = assertThrows(() => parseRuntimeAgentRunInvocationValue(invocation));
    assertStringIncludes(String(error), "tools: false requires valid");
  });

  it("deduplicates deny-all provider tools before applying the override limit", () => {
    const providerTools = Array.from({ length: 150 }, () => "web_search");
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({ providerTools }),
      forwardedProps: undefined,
    }));

    assertEquals(parsed.forwardedProps, {
      runtimeOverrides: { allowedTools: ["web_search"], toolAllowlist: ["web_search"] },
    });
  });

  it("fails closed when a deny-all invocation carries an invalid sibling override", () => {
    const invalidOverrides: unknown[] = [
      { maxSteps: 0 },
      { thinking: -1 },
      { maxOutputTokens: 1.5 },
      "all-tools",
      [],
    ];
    for (const runtimeOverrides of invalidOverrides) {
      const parsed = safeParseRuntimeAgentRunInvocationValue(createInvocation({
        agentConfig: denyAllConfig({ providerTools: ["web_search"] }),
        forwardedProps: { runtimeOverrides },
      }));
      assertEquals(parsed.success, false, `accepted ${JSON.stringify(runtimeOverrides)}`);
    }
  });

  it("rejects malformed deny-all forwardedProps instead of replacing them", () => {
    for (const forwardedProps of [null, [], "props"]) {
      const parsed = safeParseRuntimeAgentRunInvocationValue(createInvocation({
        agentConfig: denyAllConfig({ providerTools: ["web_search"] }),
        forwardedProps,
      }));
      assertEquals(parsed.success, false, `accepted ${JSON.stringify(forwardedProps)}`);
    }
  });

  it("drops deny-all provider tools that collide with host tool names", () => {
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({
        skills: ["support-triage"],
        knowledge: true,
        providerTools: [
          "invoke_agent",
          "veryfront__invoke_agent",
          "search_knowledge",
          "load_skill",
          "tool_search",
          "form_input",
          "agent_researcher",
          "web_fetch",
          "web_search",
        ],
      }),
      forwardedProps: undefined,
    }));

    assertEquals(parsed.agentConfig?.tools, []);
    assertEquals(parsed.forwardedProps, {
      runtimeOverrides: { allowedTools: ["web_search"], toolAllowlist: ["web_search"] },
    });
  });

  it("rejects malformed caller allowlists on a deny-all invocation", () => {
    const malformed: Array<Record<string, unknown>> = [
      { allowedTools: "none" },
      { allowedTools: ["web_search", 1] },
      { toolAllowlist: "none" },
      { toolAllowlist: [null] },
    ];
    for (const runtimeOverrides of malformed) {
      const parsed = safeParseRuntimeAgentRunInvocationValue(createInvocation({
        agentConfig: denyAllConfig({ providerTools: ["web_search"] }),
        forwardedProps: { runtimeOverrides },
      }));
      assertEquals(parsed.success, false, `accepted ${JSON.stringify(runtimeOverrides)}`);
    }
  });

  it("restricts agent-stream runs through toolAllowlist and narrows by a caller toolAllowlist", () => {
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({ providerTools: ["web_search", "code_execution"] }),
      forwardedProps: { runtimeOverrides: { toolAllowlist: ["code_execution", "get_file"] } },
    }));
    assertEquals(parsed.forwardedProps, {
      runtimeOverrides: { allowedTools: ["code_execution"], toolAllowlist: ["code_execution"] },
    });
  });

  it("removes caller-injected tools from a deny-all invocation", () => {
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({ providerTools: ["web_search"] }),
      tools: [
        { name: "web_search", description: "Injected caller tool", parameters: {} },
        { name: "studio_focus_component", description: "Injected UI tool", parameters: {} },
      ],
      forwardedProps: undefined,
    }));

    assertEquals(parsed.tools, []);
    assertEquals(parsed.forwardedProps, {
      runtimeOverrides: { allowedTools: ["web_search"], toolAllowlist: ["web_search"] },
    });
  });

  it("clears remote tool sources from a deny-all invocation", () => {
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({
        providerTools: ["get_file"],
        mcpServers: [{ kind: "veryfront-api", toolPolicy: { allow: ["get_file"] } }],
      }),
      forwardedProps: {
        runtimeOverrides: {
          integrationToolDefinitions: [{ name: "get_file", description: "Integration tool" }],
          serverResolvedIntegrationTools: [{ name: "get_file" }],
        },
      },
    }));

    assertEquals(parsed.agentConfig?.mcpServers, []);
    assertEquals(parsed.forwardedProps, {
      runtimeOverrides: { allowedTools: ["get_file"], toolAllowlist: ["get_file"] },
    });
  });

  it("rejects a deny-all config that is oversized only through an unknown field", () => {
    const parsed = safeParseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({
        providerTools: ["web_search"],
        unknownPadding: "x".repeat(70_000),
      }),
      tools: [{ name: "web_search", description: "Injected caller tool", parameters: {} }],
      forwardedProps: {
        runtimeOverrides: { allowedTools: ["web_search"], toolAllowlist: ["web_search"] },
      },
    }));
    assertEquals(parsed.success, false);
  });

  it("forces eager tool loading for a deny-all agent", () => {
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({ providerTools: ["web_search"], toolLoading: "deferred" }),
      forwardedProps: undefined,
    }));
    assertEquals(parsed.agentConfig?.toolLoading, "eager");
  });

  it("disables the tool-result reader for a deny-all agent", () => {
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({
        providerTools: ["web_search"],
        toolResultContext: { maxInlineBytes: 1_024 },
      }),
      forwardedProps: undefined,
    }));
    assertEquals(parsed.agentConfig?.toolResultContext, false);

    const invalid = safeParseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({ toolResultContext: { maxInlineBytes: 0 } }),
      forwardedProps: undefined,
    }));
    assertEquals(invalid.success, false);
  });

  it("enforces the forwardedProps size cap before discarding deny-all remote sources", () => {
    const padding = "x".repeat(200_000);
    for (
      const key of ["integrationToolDefinitions", "serverResolvedIntegrationTools", "toolAllowlist"]
    ) {
      const parsed = safeParseRuntimeAgentRunInvocationValue(createInvocation({
        agentConfig: denyAllConfig({ providerTools: ["web_search"] }),
        forwardedProps: {
          runtimeOverrides: { [key]: [{ name: "web_search", description: padding }] },
        },
      }));
      assertEquals(parsed.success, false, `accepted oversized ${key}`);
    }
  });

  it("rejects malformed caller-injected tools on a deny-all invocation instead of clearing them", () => {
    for (const tools of ["web_search", [{ description: "missing name" }]]) {
      const parsed = safeParseRuntimeAgentRunInvocationValue(createInvocation({
        agentConfig: denyAllConfig({ providerTools: ["web_search"] }),
        tools,
      }));
      assertEquals(parsed.success, false, `accepted ${JSON.stringify(tools)}`);
    }
  });

  it("validates deny-all agent config fields before discarding them", () => {
    const invalidFields: Array<Record<string, unknown>> = [
      { bootstrapTools: Array.from({ length: 17 }, (_, index) => `tool_${index}`) },
      { bootstrapSkill: "s".repeat(257) },
      { bootstrapSkill: "" },
      { skills: 5 },
      { skills: [""] },
      { skills: Array.from({ length: 70 }, () => "s".repeat(1_024)) },
    ];
    for (const fields of invalidFields) {
      const parsed = safeParseRuntimeAgentRunInvocationValue(createInvocation({
        agentConfig: denyAllConfig({ providerTools: ["web_search"], ...fields }),
        forwardedProps: undefined,
      }));
      assertEquals(parsed.success, false, `accepted ${Object.keys(fields).join(",")}`);
    }
  });

  it("validates the caller allowlist against the override contract before intersecting it", () => {
    const invalidOverrides: Array<Record<string, unknown>> = [
      { allowedTools: Array.from({ length: 101 }, () => "web_search") },
      { allowedTools: [""] },
      { allowedTools: ["web_search", ""] },
    ];
    for (const runtimeOverrides of invalidOverrides) {
      const parsed = safeParseRuntimeAgentRunInvocationValue(createInvocation({
        agentConfig: denyAllConfig({ providerTools: ["web_search"] }),
        forwardedProps: { runtimeOverrides },
      }));
      assertEquals(parsed.success, false, `accepted ${JSON.stringify(runtimeOverrides)}`);
    }
  });

  it("intersects large disjoint deny-all allowlists to an empty allowlist", () => {
    const providerTools = Array.from({ length: 3_000 }, (_, index) => `p${index}`);
    const toolAllowlist = Array.from({ length: 5_000 }, (_, index) => `caller_${index}`);
    const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
      agentConfig: denyAllConfig({ providerTools }),
      forwardedProps: { runtimeOverrides: { toolAllowlist } },
    }));
    assertEquals(parsed.forwardedProps, {
      runtimeOverrides: { allowedTools: [], toolAllowlist: [] },
    });
  });

  it("leaves non-deny agent tool selections unchanged", () => {
    const selections: Array<true | string[]> = [[], ["get_file"], true];
    for (const tools of selections) {
      const parsed = parseRuntimeAgentRunInvocationValue(createInvocation({
        agentConfig: {
          id: "builder",
          name: "Builder",
          description: "Builds with project skills.",
          instructions: "Use project skills.",
          tools,
          bootstrapSkill: "support-triage",
        },
      }));

      assertEquals(parsed.agentConfig?.tools, tools);
      assertEquals(parsed.agentConfig?.bootstrapSkill, "support-triage");
      assertEquals(parsed.forwardedProps, { activeChatId: "chat_123" });
    }
  });

  it("rejects request-scoped agent config for a different agent", () => {
    assertThrows(
      () =>
        getRuntimeAgentRunInvocationSchema().parse(createInvocation({
          agentConfig: {
            id: "other-agent",
            name: "Other Agent",
            description: "Does not match the requested agent.",
            instructions: "Use other instructions.",
          },
        })),
      Error,
      "agentConfig.id must match run.agentId",
    );
  });

  it("rejects oversized request-scoped agent config", () => {
    assertThrows(
      () =>
        getRuntimeAgentRunInvocationSchema().parse(createInvocation({
          agentConfig: {
            id: "builder",
            name: "Builder",
            description: "Builds with project skills.",
            instructions: "x".repeat(70_000),
          },
        })),
      Error,
      "agentConfig must be less than 64 KB",
    );
  });

  it("parses runtime agent invocation request bodies through the public helper", async () => {
    const parsed = await parseRuntimeAgentRunInvocation(
      new Request("http://localhost/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(createInvocation()),
      }),
    );

    assertEquals(parsed.run.runId, "run_root_1");
    assertEquals(parsed.context.length, 1);
  });

  it("keeps the default body limit on runtime agent invocation requests", async () => {
    const result = await parseRuntimeAgentRunInvocationOrError(
      new Request("http://localhost/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(createInvocation({
          serverResolvedProviderReplayCheckpoints: [{
            version: 1,
            messageId: "assistant-message-1",
            provider: "anthropic",
            providerBlocks: [{
              type: "provider-block",
              provider: "anthropic",
              block: {
                type: "thinking",
                thinking: "x".repeat(DEFAULT_LIMITS.maxBodySize),
                signature: "sig-private-large",
              },
            }],
            providerBlockPositions: [0],
            totalPartCount: 1,
          }],
        })),
      }),
    );

    assertInstanceOf(result, Response);
    assertEquals(result.status, 413);
  });

  it("returns a 400 response for malformed runtime agent invocation payloads", async () => {
    const result = await parseRuntimeAgentRunInvocationOrError(
      new Request("http://localhost/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ run: { runId: "run_1" } }),
      }),
    );

    assertInstanceOf(result, Response);
    assertEquals(result.status, 400);
    const body = await result.json();
    assertEquals(body.error, "Invalid runtime agent invocation");
    assertEquals(Array.isArray(body.details), true);
  });
});

describe("signed run deadlines", () => {
  for (const deadline of ["2026-05-01T00:05:00.000Z", "2026-05-01T05:35:00+05:30"]) {
    it(`preserves ${deadline} through invocation and runtime adapters`, () => {
      const base = createInvocation();
      const parsed = parseRuntimeAgentRunInvocationValue({
        ...base,
        run: { ...base.run, effectiveDeadlineAt: deadline },
      });
      assertEquals(parsed.run.effectiveDeadlineAt, deadline);
      const request = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(parsed);
      assertEquals(request.effectiveDeadlineAt, deadline);
      assertEquals(
        toRuntimeRunAgentInput(getInternalAgentStreamRequestSchema().parse(request))
          .effectiveDeadlineAt,
        deadline,
      );
    });
  }
  for (
    const deadline of [
      "tomorrow",
      "2026-05-01T00:05:00",
      "2026-02-30T00:00:00Z",
      "2026-05-01T00:05:00+25:00",
    ]
  ) {
    it(`rejects malformed absolute deadline ${deadline}`, () => {
      const base = createInvocation();
      assertEquals(
        safeParseRuntimeAgentRunInvocationValue({
          ...base,
          run: { ...base.run, effectiveDeadlineAt: deadline },
        }).success,
        false,
      );
    });
  }
});
