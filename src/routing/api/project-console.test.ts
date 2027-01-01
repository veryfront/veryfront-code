import "#veryfront/schemas/_test-setup.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createInMemoryHostRuntime } from "#veryfront/platform/compat/process.ts";
import { runTask } from "#veryfront/task/runner.ts";
import { executeProjectTool, executeTool } from "#veryfront/tool/executor.ts";
import { toolRegistry, toolRegistryInternal } from "#veryfront/tool/registry.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import { createWorkflowClient } from "#veryfront/workflow/api/workflow-client.ts";
import { MemoryBackend } from "#veryfront/workflow/backends/memory.ts";
import { step } from "#veryfront/workflow/dsl/index.ts";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { runProjectCode } from "./project-console.ts";
import { ROUTE_CONSOLE_MESSAGE_LIMIT } from "./route-console.ts";
import { WORKER_CONSOLE_LIMIT } from "#veryfront/security/sandbox/worker-console.ts";

interface Line {
  message: string;
  fields: Record<string, unknown>;
}
function recording(lines: Line[], fields: Record<string, unknown>): Logger {
  const write = (message: string) => {
    if (fields.event_kind === "route_console") lines.push({ message, fields });
  };
  return {
    debug: write,
    info: write,
    warn: write,
    error: write,
    child: (extra) => recording(lines, { ...fields, ...extra }),
    component: () => recording(lines, fields),
    time: (_label, fn) => fn(),
  };
}
let sequence = 0;
function inProject<T>(lines: Line[], fn: () => T): T {
  const projectId = `console-project-${++sequence}`;
  return runWithRequestContext({
    requestId: projectId,
    projectId,
    logger: recording(lines, { project_id: projectId }),
  }, fn);
}
const scratch = {
  makeTempDir: async () => undefined as unknown as string,
  remove: async () => {},
};
const tick = () => Promise.resolve();
function printingTool(id: string): Tool {
  return {
    id,
    type: "function",
    description: "Fixture",
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: async () => {
      console.error(`before ${id}`);
      await tick();
      console.error(`after ${id}`);
      return id;
    },
  };
}

describe("project execution console", () => {
  it("captures a failing task with its run id", async () => {
    const lines: Line[] = [];
    const result = await inProject(lines, () =>
      runTask(
        {
          runId: "failed-task",
          task: {
            id: "fail",
            name: "fail",
            definition: {
              run: () => {
                console.error("task failed marker");
                throw new Error("fixture");
              },
            },
          },
        },
        createInMemoryHostRuntime(),
        scratch,
      ));
    assertEquals(result.success, false);
    assertEquals(lines.map(({ message, fields }) => [message, fields.run_id]), [
      ["task failed marker", "failed-task"],
    ]);
  });

  it("isolates simultaneous task-backed tools across projects and runs", async () => {
    const lines: Line[] = [];
    await Promise.all(["one", "two"].map((id) =>
      inProject(lines, () =>
        runTask(
          {
            runId: id,
            targetKind: "tool",
            task: {
              id,
              name: id,
              definition: {
                run: async () => {
                  console.error(id);
                  await tick();
                  console.error(id);
                },
              },
            },
          },
          createInMemoryHostRuntime(),
          scratch,
        ))
    ));
    assertEquals(lines.length, 4);
    for (const line of lines) {
      assertEquals(line.fields.run_id, line.message);
      assertEquals(line.fields.tool_name, line.message);
    }
    assertEquals(new Set(lines.map((line) => line.fields.project_id)).size, 2);
  });

  it("captures direct tools and the registry path used by MCP", async () => {
    const lines: Line[] = [];
    const direct = printingTool("direct");
    const mcp = printingTool("mcp");
    toolRegistry.register(mcp.id, mcp);
    try {
      await inProject(lines, () =>
        Promise.all([
          executeProjectTool(direct, {}, { runId: "direct-run" }),
          executeTool(mcp.id, {}, { runId: "mcp-run" }),
        ]));
      assertEquals(lines.length, 4);
      for (const line of lines) {
        const name = String(line.fields.tool_name);
        assertStringIncludes(line.message, name);
        assertEquals(line.fields.run_id, `${name}-run`);
      }
    } finally {
      toolRegistryInternal.clearAll();
    }
  });

  it("captures workflow callbacks with their own run ids", async () => {
    const lines: Line[] = [];
    const client = createWorkflowClient({ backend: new MemoryBackend() });
    try {
      client.register({
        id: "printing",
        steps: [step("print", {
          input: (ctx) => {
            console.error(ctx.input);
            return ctx.input;
          },
          tool: {
            id: "print",
            description: "Fixture",
            execute: async (input: unknown) => {
              await tick();
              console.error(input);
              return "done";
            },
          } as Tool,
        })],
      });
      await inProject(lines, () =>
        Promise.all(["one", "two"].map(async (id) => {
          const handle = await client.start("printing", id, { runId: `workflow-${id}` });
          await handle.result();
        })));
      assertEquals(lines.length, 4);
      for (const line of lines) assertEquals(line.fields.run_id, `workflow-${line.message}`);
    } finally {
      await client.destroy();
    }
  });

  it("redacts and bounds output, shares the project budget and tolerates logger failure", async () => {
    const lines: Line[] = [];
    await inProject(lines, async () => {
      runProjectCode(() => console.error({ password: "fixture-secret" }));
      runProjectCode(() => console.error("x".repeat(ROUTE_CONSOLE_MESSAGE_LIMIT * 2)));
      for (let i = 2; i < WORKER_CONSOLE_LIMIT + 2; i++) {
        runProjectCode(() => console.error("budget"));
      }
    });
    assertEquals(lines.length, WORKER_CONSOLE_LIMIT + 1);
    assertEquals(lines[0]!.message.includes("fixture-secret"), false);
    assertEquals(lines[1]!.message.length < ROUTE_CONSOLE_MESSAGE_LIMIT + 30, true);
    const broken = recording([], {});
    broken.child = () => {
      throw new Error("logger failed");
    };
    assertEquals(
      runWithRequestContext(
        { requestId: "broken", logger: broken },
        () => runProjectCode(() => 42),
      ),
      42,
    );
  });
});
