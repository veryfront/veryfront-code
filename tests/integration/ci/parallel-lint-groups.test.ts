import { assertEquals } from "#std/assert";
import { expandTaskChain, PARALLEL_RUNNER_PATH } from "../../../scripts/lint/run-parallel-tasks.ts";

const PARALLEL_WRITE_FLAGS = ["--allow-write", "--allow-all", "-A"];

// Tasks in a parallel group share the working tree, so none may write to it.
Deno.test("parallel groups in deno.json list only existing, read-only tasks", async () => {
  const tasks: Record<string, unknown> =
    JSON.parse(await Deno.readTextFile(new URL("../../../deno.json", import.meta.url))).tasks;
  let groups = 0;
  for (const chain of Object.values(tasks)) {
    if (typeof chain !== "string") continue;
    for (const command of chain.split(" && ")) {
      if (!command.includes(PARALLEL_RUNNER_PATH)) continue;
      groups++;
      for (const entry of expandTaskChain(command)) {
        const name = entry.slice("deno task ".length);
        const body = tasks[name];
        assertEquals(typeof body, "string", `${name} must be a deno.json string task`);
        for (const flag of PARALLEL_WRITE_FLAGS) {
          assertEquals(
            String(body).split(" ").includes(flag),
            false,
            `${name} uses ${flag} and must not run in a parallel group`,
          );
        }
      }
    }
  }
  assertEquals(groups > 0, true, "expected at least one parallel group");
});
