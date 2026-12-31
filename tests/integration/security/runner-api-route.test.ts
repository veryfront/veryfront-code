/**
 * API routes of a shared runtime that may not run project code itself.
 *
 * Each scenario runs in its own process so the isolation settings, the worker
 * pool and the marks that evaluated project code leaves start empty.
 */
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";

const RUNNER_SETTINGS = {
  WORKER_ISOLATION_ENABLED: "1",
  WORKER_ISOLATION_API: "1",
  WORKER_ISOLATION_PROCESS: "1",
  // Any program that runs its arguments is a launcher.
  WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env",
};

const SCENARIOS: Array<{ name: string; scenario: string; env: Record<string, string> }> = [
  {
    name: "lists and reads published Pages files from the requested release in a runner",
    scenario: "runner-files",
    env: RUNNER_SETTINGS,
  },
  {
    name: "answers from a runner process and evaluates no project file in the server",
    scenario: "runner",
    env: RUNNER_SETTINGS,
  },
  {
    name: "evaluates the same files in the server once it is granted host execution",
    scenario: "granted",
    env: {},
  },
  { name: "answers 503 with isolation off", scenario: "off", env: {} },
  {
    name: "answers 503 when isolated code would share the server process",
    scenario: "off",
    env: { WORKER_ISOLATION_ENABLED: "1", WORKER_ISOLATION_API: "1" },
  },
  {
    name: "does not skip project middleware, which this runner does not serve",
    scenario: "middleware",
    env: RUNNER_SETTINGS,
  },
  {
    name: "answers a route that runs a text with the permissions of its process",
    scenario: "runner-text",
    env: RUNNER_SETTINGS,
  },
  {
    name: "answers from behind project middleware that runs in a runner process",
    scenario: "runner-middleware",
    // The smallest limits: middleware must not hold the worker its route needs.
    env: {
      ...RUNNER_SETTINGS,
      WORKER_ISOLATION_MIDDLEWARE: "1",
      WORKER_MAX_THREADS_PER_PROJECT: "1",
      WORKER_MAX_PER_PROJECT: "1",
      WORKER_MAX_POOL_SIZE: "1",
    },
  },
];

describe("API routes without host execution", () => {
  for (const { name, scenario, env } of SCENARIOS) {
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
          new URL("./runner-api-route.fixture.ts", import.meta.url).pathname,
          scenario,
        ],
        env,
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(60_000),
      }).output();
      const decoder = new TextDecoder();
      assertEquals(output.code, 0, decoder.decode(output.stderr) + decoder.decode(output.stdout));
    });
  }
});
