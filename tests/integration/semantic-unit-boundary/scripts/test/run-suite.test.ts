import { assert } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { waitForIntegrationBatch } from "../../../../../scripts/test/run-deno-suite.ts";

describe("integration batch shutdown", () => {
  for (const partialOutput of [false, true]) {
    it(`reports a failed render before a blocked step (partial output: ${partialOutput})`, async () => {
      const root = await makeTempDir();
      try {
        await Deno.writeTextFile(
          root + "/render.test.ts",
          `
        Deno.test("Parallel Request Handling", async (t) => {
          ${
            partialOutput
              ? 'await t.step("partial output", () => { Deno.stdout.writeSync(new TextEncoder().encode("partial")); });'
              : ""
          }
          await t.step("Concurrent Renders", async (t) => {
            await t.step("different pages", () => {
              throw new Error("SSR rendering for page1 timed out");
            });
          });
          await t.step("blocked render", async () => {
            using listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
            await listener.accept();
          });
        });
      `,
        );
        const child = new Deno.Command("deno", {
          args: [
            "test",
            "--no-config",
            "--no-check",
            "--parallel",
            "--allow-net=127.0.0.1:0",
            "render.test.ts",
          ],
          cwd: root,
          stdout: "piped",
          stderr: "null",
        }).spawn();
        let expired = false;
        const guard = setTimeout(() => {
          expired = true;
          child.kill("SIGKILL");
        }, 5000);
        try {
          let log = "";
          const decoder = new TextDecoder();
          const status = await waitForIntegrationBatch(child, {
            graceMs: 100,
            output: new WritableStream<Uint8Array>({
              write(chunk) {
                log += decoder.decode(chunk, { stream: true });
              },
            }),
          });
          assert(log.includes("different pages") && log.includes("FAILED"), log);
          assert(
            !expired,
            "batch waited for the job deadline after reporting a failed step",
          );
          assert(!status.success);
          assert(log.includes("SIGINT") && log.includes("blocked render"), log);
        } finally {
          clearTimeout(guard);
        }
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    });
  }
});
