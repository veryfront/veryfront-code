import { getBaseLogger } from "#veryfront/utils/logger/logger.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import {
  installWorkerConsole,
  runWithWorkerConsole,
  WORKER_CONSOLE_LIMIT,
  WORKER_CONSOLE_LIMIT_MESSAGE,
  WORKER_CONSOLE_MESSAGE_LIMIT,
  WORKER_CONSOLE_WINDOW_MS,
  WorkerConsoleBudget,
  type WorkerConsoleMessage,
} from "./worker-console.ts";

describe("worker console", () => {
  it("shares the project budget and refreshes it at the window boundary", () => {
    const budget = new WorkerConsoleBudget();
    for (let i = 0; i < WORKER_CONSOLE_LIMIT; i++) assert(budget.take("a", 0));
    assertEquals(budget.take("a", 1), false);
    assert(budget.warnOnce("a"));
    assertEquals(budget.warnOnce("a"), false);
    assert(budget.take("b", 1));
    assert(budget.take("a", WORKER_CONSOLE_WINDOW_MS));
    assert(budget.warnOnce("a"));
  });

  it("sends output of a level that the host does not log without starving errors", async () => {
    const originals = { ...console };
    const messages: WorkerConsoleMessage[] = [];
    const outside: unknown[][] = [];
    try {
      console.debug = (...args) => {
        outside.push(args);
      };
      installWorkerConsole((message) => messages.push(message));
      await runWithWorkerConsole("debug-flood", () => {
        for (let i = 0; i < WORKER_CONSOLE_LIMIT; i++) console.debug("debug");
        console.error("IMPORTANT");
      });
      const printed = messages.map(({ level, message }) => `${level}: ${message}`);
      assertEquals(printed, [
        ...Array(WORKER_CONSOLE_LIMIT / 2).fill("debug: debug"),
        "error: IMPORTANT",
      ]);
      assertEquals(outside, []);
    } finally {
      Object.assign(console, originals);
    }
  });

  it("preserves plain output when the host has no request logger", async () => {
    const originals = { ...console };
    const messages: WorkerConsoleMessage[] = [];
    const outside: unknown[][] = [];
    try {
      console.info = (...args) => {
        outside.push(args);
      };
      installWorkerConsole((message) => messages.push(message));
      await runWithWorkerConsole("no-logger", () => console.info("plain"), 0);
      assertEquals(messages, []);
      assertEquals(outside, [["plain"]]);
    } finally {
      Object.assign(console, originals);
    }
  });

  it("forwards every method that prints, and nothing to the console itself", async () => {
    const originals = { ...console };
    const messages: WorkerConsoleMessage[] = [];
    const outside: unknown[][] = [];
    const methods = Object.keys(originals) as (keyof typeof originals)[];
    try {
      for (const method of methods) {
        if (typeof console[method] !== "function") continue;
        Object.assign(console, {
          [method]: (...args: unknown[]) => outside.push([method, ...args]),
        });
      }
      installWorkerConsole((message) => messages.push(message));
      await runWithWorkerConsole("all", () => {
        const secret = { password: "sensitive-fixture" };
        console.dir(secret, { depth: 1 });
        console.dirxml(secret);
        console.table([secret]);
        console.group("group", secret);
        console.groupCollapsed();
        console.groupEnd();
        console.trace("trace", secret);
        console.assert(true, "passes");
        console.assert(false, "fails", secret);
        console.count("visits");
        console.count("visits");
        console.countReset("visits");
        console.count("visits");
        console.time("work");
        console.timeLog("work", secret);
        console.timeEnd("work");
        console.timeEnd("work");
      });
      const redacted = '{"password":[REDACTED]}';
      assertEquals(
        messages.map(({ level, message }) => `${level}: ${message.replace(/[\d.]+ms/, "0ms")}`),
        [
          `info: ${redacted}`,
          `info: ${redacted}`,
          `info: [${redacted}]`,
          `info: group ${redacted}`,
          `info: Trace: trace ${redacted}`,
          `error: Assertion failed: fails ${redacted}`,
          "info: visits: 1",
          "info: visits: 2",
          "info: visits: 1",
          `info: work: 0ms ${redacted}`,
          "info: work: 0ms",
        ],
      );
      // These print nothing.
      assertEquals(outside, [["groupEnd"]]);
    } finally {
      Object.assign(console, originals);
    }
  });

  it("bounds formatting and sending, redacts, and preserves captured references", async () => {
    const originals = { ...console };
    const messages: WorkerConsoleMessage[] = [];
    try {
      const outside: unknown[][] = [];
      console.info = (...args) => {
        outside.push(args);
      };
      installWorkerConsole((message) => messages.push(message));
      console.info("outside");
      assertEquals(outside, [["outside"]]);
      assertEquals(messages.length, 0);
      await runWithWorkerConsole("framework", () => {
        getBaseLogger("server").warn("framework passthrough");
      });
      assertEquals(messages.length, 0, "framework logs must not become route console events");
      const log = console.log;
      await Promise.all(["a", "b"].map((id) =>
        runWithWorkerConsole(id, async () => {
          await Promise.resolve();
          log("message", { token: "sensitive-fixture", value: 3 });
        })
      ));
      assertEquals(messages.map((message) => message.id), ["a", "b"]);
      assertEquals(messages[0]!.level, "info");
      assert(!messages[0]!.message.includes("sensitive-fixture"));
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let detached!: Promise<void>;
      await runWithWorkerConsole("ended", () => {
        detached = released.then(() => log("late"));
      });
      release();
      await detached;
      assertEquals(messages.slice(2).map(({ id, message }) => [id, message]), [["ended", "late"]]);
      messages.pop();
      await runWithWorkerConsole("large", () => log("x".repeat(20_000)));
      assert(messages[2]!.message.length <= WORKER_CONSOLE_MESSAGE_LIMIT);
      let reads = 0;
      const value = {
        get field() {
          reads++;
          return "unexpected";
        },
      };
      await runWithWorkerConsole("flood", () => {
        for (let i = 0; i < 200; i++) log(value);
      });
      // The line that was removed above counts as well.
      assertEquals(messages.length, WORKER_CONSOLE_LIMIT);
      assertEquals(messages.at(-1)?.message, WORKER_CONSOLE_LIMIT_MESSAGE);
      assertEquals(messages.filter((message) => message.limited).length, 1);
      assertEquals(reads, 0);
    } finally {
      Object.assign(console, originals);
    }
  });
});
