import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import {
  getHostedChildWrittenArtifactPath,
  isHostedChildCreateFileAlreadyExistsResult,
  isHostedChildTextProjectArtifactPrompt,
  normalizeHostedChildArtifactPath,
  withHostedChildRerunnableFileWriteFallbacks,
} from "./child-artifact-support.ts";

Deno.test("isHostedChildTextProjectArtifactPrompt recognizes markdown artifact cues", () => {
  assertEquals(isHostedChildTextProjectArtifactPrompt("Create a markdown research report"), true);
  assertEquals(isHostedChildTextProjectArtifactPrompt("Write to docs/output.md"), true);
  assertEquals(isHostedChildTextProjectArtifactPrompt("Build a React component"), false);
});

Deno.test("isHostedChildCreateFileAlreadyExistsResult recognizes direct and nested tool errors", () => {
  assertEquals(
    isHostedChildCreateFileAlreadyExistsResult({
      isError: true,
      content: [{ type: "text", text: "The file already exists at /docs/report.md" }],
    }),
    true,
  );

  assertEquals(
    isHostedChildCreateFileAlreadyExistsResult({
      error: "tool_error",
      message: "File already exists: research/ai-coding-agents/sources.md",
    }),
    true,
  );

  assertEquals(
    isHostedChildCreateFileAlreadyExistsResult({
      output: {
        error: "tool_error",
        message: "File already exists: research/ai-coding-agents/sources.md",
      },
    }),
    true,
  );
});

Deno.test("isHostedChildCreateFileAlreadyExistsResult rejects successful or unknown results", () => {
  assertEquals(
    isHostedChildCreateFileAlreadyExistsResult({
      content: [{ type: "text", text: "File created" }],
    }),
    false,
  );
  assertEquals(isHostedChildCreateFileAlreadyExistsResult(null), false);
  assertEquals(isHostedChildCreateFileAlreadyExistsResult("string"), false);
  assertEquals(isHostedChildCreateFileAlreadyExistsResult(42), false);
});

Deno.test("structured create-file conditions decide collisions independently of message text", () => {
  for (
    const result of [
      { isError: true, _meta: { condition: { slug: "resource-already-exists" } } },
      { error: "tool_error", condition: { slug: "resource-already-exists" } },
      { output: { isError: true, _meta: { condition: { slug: "resource-already-exists" } } } },
    ]
  ) {
    assertEquals(isHostedChildCreateFileAlreadyExistsResult(result), true);
  }
  assertEquals(
    isHostedChildCreateFileAlreadyExistsResult({
      isError: true,
      _meta: { condition: { slug: "concurrency-error" } },
      message: "File already exists",
    }),
    false,
  );
});

Deno.test("normalizeHostedChildArtifactPath normalizes project artifact paths", () => {
  assertEquals(normalizeHostedChildArtifactPath("docs/report.md"), "/docs/report.md");
  assertEquals(normalizeHostedChildArtifactPath("./plans/report.md"), "/plans/report.md");
  assertEquals(normalizeHostedChildArtifactPath("'/plans/report.md,'"), "/plans/report.md");
  assertEquals(normalizeHostedChildArtifactPath("https://example.com/report.md"), null);
  assertEquals(normalizeHostedChildArtifactPath("/workspace/report.md"), null);
  assertEquals(normalizeHostedChildArtifactPath("../report.md"), null);
  assertEquals(normalizeHostedChildArtifactPath("docs/../report.md"), null);
});

Deno.test("getHostedChildWrittenArtifactPath returns normalized paths for writing tools", () => {
  assertEquals(
    getHostedChildWrittenArtifactPath({
      toolName: "create_file",
      toolInput: { path: "docs/report.md", content: "hello" },
      toolOutput: { content: [{ text: "created" }] },
    }),
    "/docs/report.md",
  );

  assertEquals(
    getHostedChildWrittenArtifactPath({
      toolName: "update_file",
      toolInput: { path: "/plans/research.md", content: "updated" },
      toolOutput: {},
    }),
    "/plans/research.md",
  );
});

Deno.test("getHostedChildWrittenArtifactPath ignores non-writing tools, failed writes, and missing paths", () => {
  assertEquals(
    getHostedChildWrittenArtifactPath({
      toolName: "bash",
      toolInput: { path: "docs/report.md" },
      toolOutput: {},
    }),
    null,
  );
  assertEquals(
    getHostedChildWrittenArtifactPath({
      toolName: "create_file",
      toolInput: { path: "test.md" },
      toolOutput: { isError: true, content: [{ text: "failed" }] },
    }),
    null,
  );
  assertEquals(
    getHostedChildWrittenArtifactPath({
      toolName: "create_file",
      toolInput: { path: "test.md" },
      toolOutput: { error: "tool_error", message: "File already exists: test.md" },
    }),
    null,
  );
  assertEquals(
    getHostedChildWrittenArtifactPath({
      toolName: "create_file",
      toolInput: { content: "no path" },
      toolOutput: {},
    }),
    null,
  );
});

Deno.test("withHostedChildRerunnableFileWriteFallbacks retries existing create_file results through update_file", async () => {
  const updateInputs: unknown[] = [];
  const infoLogs: unknown[] = [];
  const tools = withHostedChildRerunnableFileWriteFallbacks({
    tools: {
      create_file: {
        execute: () => ({
          isError: true,
          content: [{ type: "text", text: "File already exists at /plans/report.md" }],
        }),
      },
      update_file: {
        execute: (input) => {
          updateInputs.push(input);
          return { success: true };
        },
      },
    },
    logger: {
      info: (_message, metadata) => {
        infoLogs.push(metadata);
      },
    },
  });

  const result = await tools.create_file?.execute?.({
    project_reference: "project-1",
    branch: "branch-1",
    path: "/plans/report.md",
    content: "# Report",
  });

  assertEquals(result, { success: true });
  assertEquals(updateInputs, [{
    project_reference: "project-1",
    branch: "branch-1",
    file_path: "/plans/report.md",
    content: "# Report",
  }]);
  assertEquals(infoLogs, [{ path: "/plans/report.md" }]);
});

Deno.test("withHostedChildRerunnableFileWriteFallbacks keeps original result when fallback inputs are missing", async () => {
  const originalResult = {
    isError: true,
    content: [{ type: "text", text: "File already exists at /plans/report.md" }],
  };
  let updateCallCount = 0;
  const tools = withHostedChildRerunnableFileWriteFallbacks({
    tools: {
      create_file: {
        execute: () => originalResult,
      },
      update_file: {
        execute: () => {
          updateCallCount += 1;
          return { success: true };
        },
      },
    },
  });

  const result = await tools.create_file?.execute?.({
    path: "/plans/report.md",
    content: "# Report",
  });

  assertEquals(result, originalResult);
  assertEquals(updateCallCount, 0);
});

Deno.test("canonical child file writes report artifact paths", () => {
  for (const toolName of ["veryfront__create_file", "veryfront__update_file"]) {
    assertEquals(
      getHostedChildWrittenArtifactPath({
        toolName,
        toolInput: { path: "report.md" },
        toolOutput: { structuredContent: { success: true } },
      }),
      "/report.md",
    );
  }
});

Deno.test("withHostedChildRerunnableFileWriteFallbacks never falls back after an approval refusal", async () => {
  const updates: unknown[] = [];
  const refusal = {
    status: "not_approved",
    outcome: "denied",
    tool: "create_file",
    comment: "file already exists, leave it",
    message: 'The call to "create_file" was denied: file already exists, leave it',
  };
  const tools = withHostedChildRerunnableFileWriteFallbacks({
    tools: {
      create_file: { execute: () => refusal },
      update_file: { execute: (input) => updates.push(input) },
    },
  });

  const result = await tools.create_file?.execute?.({
    project_reference: "project-1",
    path: "/plans/report.md",
    content: "# Report",
  });

  assertEquals(result, refusal);
  assertEquals(updates, []);
});

Deno.test("withHostedChildRerunnableFileWriteFallbacks runs the fallback update as the create's own call", async () => {
  const callIds: Array<string | undefined> = [];
  const tools = withHostedChildRerunnableFileWriteFallbacks({
    tools: {
      create_file: {
        execute: (_input, context) => {
          callIds.push(context?.toolCallId);
          return { isError: true, message: "File already exists" };
        },
      },
      update_file: {
        execute: (_input, context) => {
          callIds.push(context?.toolCallId);
          return { success: true };
        },
      },
    },
  });

  await tools.create_file?.execute?.(
    { project_reference: "project-1", path: "/plans/report.md", content: "# Report" },
    { toolCallId: "call-1" },
  );

  // The gate keys a gated update by its tool name, so it still asks for its own approval.
  assertEquals(callIds, ["call-1", "call-1"]);
});

Deno.test("getHostedChildWrittenArtifactPath reads the file_path of an update", () => {
  assertEquals(
    getHostedChildWrittenArtifactPath({
      toolName: "veryfront__update_file",
      toolInput: { file_path: "report.md" },
      toolOutput: { structuredContent: { success: true } },
    }),
    "/report.md",
  );
});
