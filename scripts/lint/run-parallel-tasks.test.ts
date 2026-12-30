import { assertEquals } from "#std/assert";
import { expandTaskChain, PARALLEL_RUNNER_PATH, runTasks } from "./run-parallel-tasks.ts";

Deno.test("expandTaskChain expands a parallel group in place", () => {
  const chain = [
    "deno task fmt:check",
    `deno run --allow-read=deno.json --allow-run=deno ${PARALLEL_RUNNER_PATH} lint:a lint:b`,
    "deno task typecheck",
  ].join(" && ");
  assertEquals(expandTaskChain(chain), [
    "deno task fmt:check",
    "deno task lint:a",
    "deno task lint:b",
    "deno task typecheck",
  ]);
});

Deno.test("expandTaskChain leaves a chain without groups unchanged", () => {
  assertEquals(expandTaskChain("deno task a && deno task b"), ["deno task a", "deno task b"]);
});

Deno.test("runTasks keeps input order, caps concurrency and runs every task", async () => {
  let running = 0;
  let peak = 0;
  const results = await runTasks(["a", "b", "c", "d", "e"], 2, async (name) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, name === "a" ? 20 : 5));
    running--;
    return { success: name !== "c", output: new TextEncoder().encode(name) };
  });
  assertEquals(peak, 2);
  assertEquals(results.map((result) => result.name), ["a", "b", "c", "d", "e"]);
  assertEquals(results.map((result) => result.success), [true, true, false, true, true]);
});
