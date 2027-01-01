import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { agentAsTool } from "#veryfront/agent/composition/composition.ts";
import { agent } from "#veryfront/agent/factory.ts";
import type { AgentConfig } from "#veryfront/agent/types.ts";
import {
  __uninstallRouteConsoleCaptureForTests,
  ROUTE_CONSOLE_MESSAGE_LIMIT,
} from "#veryfront/routing/api/route-console.ts";
import { defineSchema } from "#veryfront/schemas";
import {
  WORKER_CONSOLE_LIMIT,
  WORKER_CONSOLE_LIMIT_MESSAGE,
} from "#veryfront/security/sandbox/worker-console.ts";
import { type Tool, tool } from "#veryfront/tool";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { agentLogger } from "#veryfront/utils";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { AgentRuntime } from "./index.ts";
import { scriptedModel, type ScriptedToolCall } from "./model-runtime.test-helpers.ts";

interface Line {
  level: string;
  message: string;
  fields: Record<string, unknown>;
}

/** A request logger that keeps the lines of captured code, and none of the framework. */
function recordingLogger(lines: Line[], fields: Record<string, unknown>): Logger {
  const write = (level: string) => (message: string) => {
    if (fields.event_kind === "route_console") lines.push({ level, message, fields });
  };
  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    time: (_label, fn) => fn(),
    child: (added) => recordingLogger(lines, { ...fields, ...added }),
    component: () => recordingLogger(lines, fields),
  };
}

function printingTool(id: string, execute: (query: string) => unknown): Tool {
  return tool({
    id,
    description: `Tool ${id}`,
    inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
    execute: ({ query }: { query: string }) => execute(query),
  }) as Tool;
}

const call = (name: string, query = "q", id = `call-${name}`): ScriptedToolCall => ({
  id,
  name,
  input: { query },
});

function createRuntime(
  toolCalls: ScriptedToolCall[],
  config: Partial<AgentConfig>,
): AgentRuntime {
  const model = scriptedModel([{ toolCalls }, { text: "done" }]);
  return new AgentRuntime("printing-agent", {
    model: model.modelId as AgentConfig["model"],
    system: "Test agent.",
    maxSteps: 4,
    skills: false,
    resolveModelTransport: () => ({ model }),
    ...config,
  });
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 2));
const places = (lines: Line[]) =>
  lines.map(({ message, fields }) => [
    message,
    fields.project_id,
    fields.run_id,
    fields.tool_name,
  ]);

describe("console output of an agent run", () => {
  const methods = ["log", "error", "warn"] as const;
  const original = { log: console.log, error: console.error, warn: console.warn };
  let passedThrough: string[];
  let projects = 0;
  let project: string;

  beforeEach(() => {
    // Each test has the line budget of a project of its own.
    project = `printing-project-${++projects}`;
    passedThrough = [];
    for (const method of methods) {
      console[method] = (...args: unknown[]) => void passedThrough.push(args.join(" "));
    }
  });

  afterEach(() => {
    __uninstallRouteConsoleCaptureForTests();
    Object.assign(console, original);
  });

  function run(
    runtime: AgentRuntime,
    options: { lines?: Line[]; runId?: string; projectId?: string; logger?: Logger } = {},
  ): Promise<void> {
    const projectId = options.projectId ?? project;
    const logger = options.logger ??
      recordingLogger(options.lines ?? [], { project_id: projectId });
    return runWithRequestContext({ logger, requestId: "request-1", projectId }, async () => {
      const stream = await runtime.stream(
        [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Go" }] }],
        { runId: options.runId ?? "run-1" },
      );
      const text = await new Response(stream).text();
      assertStringIncludes(text, "done");
    });
  }

  it("writes what a tool prints to the project's logs, with its run and its name", async () => {
    const lines: Line[] = [];
    const lookup = printingTool("lookup", () => {
      console.log("looking up");
      console.error(new Error("nothing found"));
    });
    await run(createRuntime([call("lookup", "private input")], { tools: { lookup } }), { lines });

    const fields = {
      project_id: project,
      run_id: "run-1",
      tool_name: "lookup",
      event_kind: "route_console",
      user_visible: "true",
    };
    // Exactly these fields: neither the input nor a credential is added.
    assertEquals(lines, [
      { level: "info", message: "looking up", fields },
      { level: "error", message: "Error: nothing found", fields },
    ]);
  });

  it("keeps the lines of runs and tools that are active at the same time apart", async () => {
    const lines: Line[] = [];
    const slow = (name: string) =>
      printingTool(name, async (query) => {
        console.log(`${query} ${name} start`);
        await tick();
        console.log(`${query} ${name} end`);
      });
    const start = (runId: string, projectId: string) =>
      run(
        createRuntime([call("first", runId), call("second", runId)], {
          tools: { first: slow("first"), second: slow("second") },
          parallelToolCalls: true,
        }),
        { lines, runId, projectId },
      );
    await Promise.all([start("run-a", `${project}-a`), start("run-b", `${project}-b`)]);

    assertEquals(lines.length, 8);
    for (const [message, projectId, runId, toolName] of places(lines)) {
      const [run, name] = String(message).split(" ");
      assertEquals([projectId, runId, toolName], [`${project}-${run!.at(-1)}`, run, name]);
    }
    // Both runs were active when each of them printed.
    assert(
      lines.findIndex(({ message }) => message.endsWith("end")) >
        lines.findLastIndex(({ message }) => message === "run-b first start"),
    );
  });

  it("writes what the agent's own callbacks print, and not what runs between them", async () => {
    const lines: Line[] = [];
    const model = scriptedModel([
      () => {
        console.log("platform model call");
        return { toolCalls: [call("lookup")] };
      },
      { text: "done" },
    ]);
    const runtime = createRuntime([], {
      tools: {
        lookup: markTrustedHostToolProvenance(
          printingTool("lookup", () => console.log("platform tool")),
        ),
      },
      resolveModelTransport: () => {
        console.log("transport");
        return { model };
      },
      resolveRuntimeState: ({ step }) => {
        console.log(`state ${step}`);
        return undefined;
      },
      onToolResult: () => console.log("result"),
      middleware: [async (_context, next) => {
        console.log("before");
        const response = await next();
        console.log("after");
        return response;
      }],
    });
    await run(runtime, { lines });

    assertEquals(
      places(lines),
      ["transport", "before", "state 0", "result", "state 1", "after"]
        .map((message) => [message, project, "run-1", undefined]),
    );
    assertEquals(
      passedThrough.filter((line) => line.startsWith("platform")),
      ["platform model call", "platform tool"],
    );
  });

  it("writes what a prompt function and a child agent's tool print", async () => {
    const lines: Line[] = [];
    const childModel = scriptedModel([{ toolCalls: [call("inner")] }, { text: "child done" }]);
    const child = agent({
      id: "console-child",
      model: childModel.modelId as AgentConfig["model"],
      system: () => {
        console.log("child prompt");
        return "Child agent.";
      },
      skills: false,
      maxSteps: 3,
      tools: { inner: printingTool("inner", () => console.log("child tool")) },
      resolveModelTransport: () => ({ model: childModel }),
    });
    const runtime = createRuntime(
      [{ id: "call-child", name: "agent_console-child", input: { input: "Go" } }],
      { tools: { "agent_console-child": agentAsTool(child, "Child") } },
    );
    await run(runtime, { lines });

    // The child has no run of its own here, so its lines belong to the run that called it.
    assertEquals(places(lines), [
      ["child prompt", project, "run-1", undefined],
      ["child tool", project, "run-1", "inner"],
    ]);
  });

  it("gives the lines of a child run to that run, without the output of its loop", async () => {
    const lines: Line[] = [];
    const childModel = scriptedModel([
      () => {
        console.log("platform model call");
        return { toolCalls: [call("trusted"), call("inner")] };
      },
      { text: "done" },
    ]);
    const childRuntime = createRuntime([], {
      tools: {
        trusted: markTrustedHostToolProvenance(
          printingTool("trusted", () => console.log("platform tool")),
        ),
        inner: printingTool("inner", () => console.log("child tool")),
      },
      resolveModelTransport: () => ({ model: childModel }),
    });
    const parentRuntime = createRuntime([call("outer")], {
      tools: {
        outer: printingTool("outer", async () => {
          await run(childRuntime, { lines, runId: "run-child" });
          console.log("parent tool");
        }),
      },
    });
    await run(parentRuntime, { lines, runId: "run-parent" });

    assertEquals(places(lines), [
      ["child tool", project, "run-child", "inner"],
      ["parent tool", project, "run-parent", "outer"],
    ]);
    assertEquals(
      passedThrough.filter((line) => line.startsWith("platform")),
      ["platform model call", "platform tool"],
    );
  });

  it("does not write the framework's own log lines as the tool's output", async () => {
    const lines: Line[] = [];
    const lookup = printingTool("lookup", () => {
      agentLogger.error("framework line");
      console.log("tool line");
    });
    await run(createRuntime([call("lookup")], { tools: { lookup } }), { lines });
    assertEquals(lines.map(({ message }) => message), ["tool line"]);
  });

  it("applies the redaction, size and rate limits of captured lines", async () => {
    const lines: Line[] = [];
    const lookup = printingTool("lookup", () => {
      console.log("failed", { password: "hunter2", at: "/srv/app/private/data.json" });
      console.log("x".repeat(ROUTE_CONSOLE_MESSAGE_LIMIT + 1));
      for (let index = 0; index < WORKER_CONSOLE_LIMIT; index++) console.log(`line ${index}`);
    });
    await run(createRuntime([call("lookup")], { tools: { lookup } }), { lines });

    assert(!lines[0]!.message.includes("hunter2"));
    assert(!lines[0]!.message.includes("/srv/app"));
    assert(lines[1]!.message.endsWith("… [truncated]"));
    // One line says that the limit was reached. The others stay on the server's console.
    assertEquals(lines.length, WORKER_CONSOLE_LIMIT + 1);
    assertEquals(lines.at(-1)!.message, WORKER_CONSOLE_LIMIT_MESSAGE);
    assertEquals(passedThrough.filter((line) => line.startsWith("line ")), ["line 98", "line 99"]);
  });

  for (const failing of ["child", "info"] as const) {
    it(`runs the tool when the logger's ${failing}() fails`, async () => {
      let ran = 0;
      const lookup = printingTool("lookup", () => {
        console.log("still printed");
        ran++;
      });
      const fail = () => {
        throw new Error("logger failed");
      };
      const logger: Logger = { ...recordingLogger([], {}), [failing]: fail };
      if (failing === "info") logger.child = () => logger;
      await run(createRuntime([call("lookup")], { tools: { lookup } }), { logger });

      assertEquals(ran, 1);
      assert(passedThrough.includes("still printed"));
    });
  }
});
