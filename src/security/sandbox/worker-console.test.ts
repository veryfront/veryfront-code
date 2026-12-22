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

  it("leaves disabled debug output on the console without starving errors", async () => {
    const originals = {
      log: console.log,
      info: console.info,
      warn: console.warn,
      error: console.error,
      debug: console.debug,
    };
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
      assertEquals(messages.map(({ level, message }) => ({ level, message })), [{
        level: "error",
        message: "IMPORTANT",
      }]);
      assertEquals(outside.length, WORKER_CONSOLE_LIMIT);
    } finally {
      Object.assign(console, originals);
    }
  });

  it("preserves plain output when the host has no request logger", async () => {
    const originals = {
      log: console.log,
      info: console.info,
      warn: console.warn,
      error: console.error,
      debug: console.debug,
    };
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

  it("bounds formatting and sending, redacts, and preserves captured references", async () => {
    const originals = {
      log: console.log,
      info: console.info,
      warn: console.warn,
      error: console.error,
      debug: console.debug,
    };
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
      assertEquals(messages.length, 2);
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
      assertEquals(messages.length, WORKER_CONSOLE_LIMIT + 1);
      assertEquals(messages.at(-1)?.message, WORKER_CONSOLE_LIMIT_MESSAGE);
      assertEquals(messages.filter((message) => message.limited).length, 1);
      assertEquals(reads, 0);
    } finally {
      for (const method of ["log", "info", "warn", "error", "debug"] as const) {
        console[method] = originals[method];
      }
    }
  });
});
