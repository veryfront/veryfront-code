import { assertEquals } from "#std/assert";
import {
  isServerSource,
  timerSites,
  unscopedTimers,
} from "./check-timer-context.ts";

Deno.test("rejects new unscoped timers, including bound and qualified timers", () => {
  for (
    const source of [
      "setInterval(() => log(), 1000)",
      "const schedule = globalThis.setTimeout; schedule(tick, 1000)",
      "const { setInterval: schedule } = globalThis; schedule(tick, 1000)",
      "const first = setTimeout; const second = first; second(tick, 1000)",
      "globalThis.setTimeout(() => log(), 60000)",
      'globalThis["setInterval"](tick, 1000)',
      "const hostSetTimeout = globalThis.setTimeout.bind(globalThis); hostSetTimeout(tick, 1000)",
    ]
  ) assertEquals(unscopedTimers("src/new.ts", source).length, 1);
});
Deno.test("accepts explicit server and request ownership", () => {
  for (
    const source of [
      "runOutsideRequests(() => setInterval(tick, 1000))",
      "runOutsideRequests(setInterval.bind(undefined, tick, 1000))",
      "captureRequestContext()(setTimeout.bind(undefined, tick, 1000))",
      "captureRequestContext()(() => setTimeout(tick, 1000))",
    ]
  ) assertEquals(unscopedTimers("src/new.ts", source).length, 0);
});
Deno.test("a nearby context call or an unrelated exception does not bless a timer", () => {
  const source = "runOutsideRequests(work); setInterval(tick, 1000)";
  assertEquals(unscopedTimers("src/new.ts", source).length, 1);
  const exception = {
    file: "src/new.ts",
    source: "setTimeout(resolve, 10)",
    reason: "One awaited delay; no background work",
  };
  assertEquals(
    unscopedTimers(exception.file, exception.source, [exception]).length,
    0,
  );
  assertEquals(
    unscopedTimers(exception.file, `${exception.source};${exception.source}`, [
      exception,
    ]).length,
    1,
  );
  assertEquals(
    unscopedTimers(exception.file, "setTimeout(other, 10)", [exception]).length,
    1,
  );
  assertEquals(
    unscopedTimers("src/other.ts", exception.source, [exception]).length,
    1,
  );
});
Deno.test("ignores comments and browser script strings but scans server extensions", () => {
  assertEquals(
    timerSites(
      "src/new.ts",
      "// setInterval(tick, 1000)\nconst html = `setTimeout(tick, 1)`;",
    ).length,
    0,
  );
  assertEquals(isServerSource("src/react/components/page.tsx"), false);
  assertEquals(
    isServerSource("extensions/ext-dev-ui-react/src/page.tsx"),
    false,
  );
  assertEquals(
    isServerSource("extensions/ext-bundler-esbuild/src/index.ts"),
    true,
  );
  assertEquals(isServerSource("src/server/page.ts"), true);
});
