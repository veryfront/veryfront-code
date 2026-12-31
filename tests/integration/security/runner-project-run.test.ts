/**
 * Task and eval runs of a shared runtime that may not run project code itself.
 *
 * Each scenario runs in its own process so the isolation settings, the worker
 * pool and the marks that evaluated project code leaves start empty.
 */
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";

const WORKER_SETTINGS = { WORKER_ISOLATION_ENABLED: "1", WORKER_ISOLATION_AGENTS: "1" };

const SCENARIOS: Array<{ name: string; args: string[]; env: Record<string, string> }> = [
  {
    name: "keep credentials out of the project process at launch and during task and eval runs",
    args: ["runner"],
    env: {
      ...WORKER_SETTINGS,
      WORKER_ISOLATION_PROCESS: "1",
      // Any program that runs its arguments is a launcher.
      WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env",
    },
  },
  {
    name: "are refused when isolated code would share the server process",
    args: ["refused", "WORKER_ISOLATION_PROCESS"],
    env: WORKER_SETTINGS,
  },
  {
    name: "are refused with isolation off",
    args: ["refused", "isolated project runtime"],
    env: {},
  },
];

describe("project runs without host execution", () => {
  for (const { name, args, env } of SCENARIOS) {
    it(name, { ignore: !isDeno }, async () => {
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--no-check",
          "--node-modules-dir=manual",
          "--frozen",
          "--unstable-worker-options",
          "--unstable-net",
          "--allow-all",
          new URL("./runner-project-run.fixture.ts", import.meta.url).pathname,
          ...args,
        ],
        env,
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(90_000),
      }).output();
      const decoder = new TextDecoder();
      assertEquals(output.code, 0, decoder.decode(output.stderr) + decoder.decode(output.stdout));
    });
  }
});
