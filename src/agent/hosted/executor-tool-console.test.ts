import "#veryfront/schemas/_test-setup.ts";
import { ROUTE_CONSOLE_MESSAGE_LIMIT } from "#veryfront/routing/api/route-console.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import {
  projectConsoleBudget,
  WORKER_CONSOLE_LIMIT,
  WORKER_CONSOLE_LIMIT_MESSAGE,
  WORKER_CONSOLE_MESSAGE_LIMIT,
} from "#veryfront/security/sandbox/worker-console.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import {
  __resetLoggerConfigForTests,
  __subscribeLogRecordEmitter,
  type LogEntry,
} from "#veryfront/utils/logger/logger.ts";
import { createToolConsoleTransport, recordToolConsole } from "./executor-tool-console.ts";

describe("executor tool console", () => {
  it("only sends bounded, redacted frames to a host that opted in", () => {
    const transport = createToolConsoleTransport();
    const frames: JsonValue[] = [];
    const send = (frame: JsonValue) => frames.push(frame);
    transport.run(() => console.log("before opt-in"), send);
    assertEquals(frames, []);
    transport.enable();
    transport.run(() => {
      console.log("lookup", { password: "private-value", path: "/srv/app/private/data.json" });
      console.warn("https://example.test/?access_token=private-value");
      console.info("x".repeat(ROUTE_CONSOLE_MESSAGE_LIMIT + 1));
      for (let i = 0; i < WORKER_CONSOLE_LIMIT; i++) console.error("more");
    }, send);
    assertEquals(frames.length, WORKER_CONSOLE_LIMIT + 1);
    const wire = JSON.stringify(frames);
    assert(!wire.includes("private-value"));
    assert(!wire.includes("/srv/app"));
    assert(wire.includes("[REDACTED]"));
    assert(wire.includes("… [truncated]"));
    assertEquals(frames.at(-1), { type: "console", level: "warn", limited: true, message: "" });
  });

  it("drops a failed write without replaying or failing the callback", () => {
    const transport = createToolConsoleTransport();
    transport.enable();
    let calls = 0;
    let writes = 0;
    const result = transport.run(() => {
      calls++;
      console.warn("line");
      return 42;
    }, () => {
      writes++;
      throw new Error("transport unavailable");
    });
    assertEquals({ result, calls, writes }, { result: 42, calls: 1, writes: 1 });
  });

  it("rejects forged fields and shares the host project budget with other runs and workers", () => {
    const lines: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((line) => lines.push(line));
    const project = "shared-console-project";
    const line = { type: "console", level: "error", message: "valid" };
    try {
      for (let i = 1; i < WORKER_CONSOLE_LIMIT; i++) assert(projectConsoleBudget.take(project));
      for (
        const invalid of [
          { ...line, run_id: "other" },
          { ...line, project_id: "other" },
          { ...line, tool_name: "other" },
          { ...line, level: "child" },
          { ...line, message: "x".repeat(WORKER_CONSOLE_MESSAGE_LIMIT + 1) },
        ]
      ) recordToolConsole(project, "run-a", "one", invalid);
      recordToolConsole(project, "run-a", "one", line);
      recordToolConsole(project, "run-b", "two", line);
      recordToolConsole(project, "run-c", "three", line);
      recordToolConsole("distinct-project", "run-d", "four", line);
      assertEquals(lines.map(({ message, run_id, tool_name }) => [message, run_id, tool_name]), [
        ["valid", "run-a", "one"],
        [WORKER_CONSOLE_LIMIT_MESSAGE, "run-b", "two"],
        ["valid", "run-d", "four"],
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("keeps lines below the log level and still records them", () => {
    const lines: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((line) => lines.push(line));
    setEnv("LOG_LEVEL", "INFO");
    __resetLoggerConfigForTests();
    try {
      const transport = createToolConsoleTransport();
      transport.enable();
      const frames: JsonValue[] = [];
      transport.run(() => console.debug("below level"), (frame) => frames.push(frame));
      assertEquals(frames.length, 1);
      recordToolConsole("level-project", "run-a", "one", frames[0]!);
      assertEquals(lines.map(({ message }) => message), ["below level"]);
    } finally {
      unsubscribe();
      deleteEnv("LOG_LEVEL");
      __resetLoggerConfigForTests();
    }
  });
});
