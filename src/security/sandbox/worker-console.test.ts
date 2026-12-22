import { getBaseLogger } from "#veryfront/utils/logger/logger.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import {
  installWorkerConsole,
  runWithWorkerConsole,
  WORKER_CONSOLE_LIMIT,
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
    assert(budget.take("b", 1));
    assert(budget.take("a", WORKER_CONSOLE_WINDOW_MS));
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
      assertEquals(messages.length, WORKER_CONSOLE_LIMIT);
      assertEquals(reads, 0);
    } finally {
      for (const method of ["log", "info", "warn", "error", "debug"] as const) {
        console[method] = originals[method];
      }
    }
  });
});
