/**
 * API worker reuse in the hosted proxy runtime.
 *
 * Each scenario runs in its own process so the worker pool, the isolation
 * flags and the API handler cache start empty.
 */
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";

const SCENARIOS: Record<string, string> = {
  "production-release":
    "serves sequential requests for one release without a config file from one worker",
  "preview": "serves sequential preview requests from one worker",
  "new-release":
    "starts one new worker for a new release and keeps each release warm",
  "env-change":
    "starts one new worker when an env value changes and never serves the old value",
  "two-projects": "never lets two projects share a worker",
};

describe("hosted API worker reuse", () => {
  for (const [scenario, name] of Object.entries(SCENARIOS)) {
    it(name, { ignore: !isDeno }, async () => {
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--no-check",
          // Other test files in this process scan node_modules; a child run
          // that re-links it can race them. Use the installed tree as is.
          "--node-modules-dir=manual",
          "--frozen",
          "--unstable-worker-options",
          "--unstable-net",
          "--allow-read",
          "--allow-write",
          "--allow-run",
          "--allow-env",
          "--allow-sys",
          "--allow-ffi",
          "--allow-net=127.0.0.1",
          new URL("./hosted-api-worker-reuse.fixture.ts", import.meta.url)
            .pathname,
          scenario,
        ],
        env: { WORKER_ISOLATION_ENABLED: "1", WORKER_ISOLATION_API: "1" },
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(60_000),
      }).output();
      assertEquals(
        output.code,
        0,
        new TextDecoder().decode(output.stderr) +
          new TextDecoder().decode(output.stdout),
      );
    });
  }
});
