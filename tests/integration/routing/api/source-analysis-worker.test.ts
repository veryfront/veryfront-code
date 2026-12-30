// @veryfront-test runtime-guarded-deno
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import type { SourceAnalysisWorkerResponse } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";

const WORKER_ENTRY = new URL(
  "../../../../src/routing/api/module-loader/source-analysis-worker-entry.ts",
  import.meta.url,
);

/** Each line reads every value the variable had before. */
function demandingSource(): string {
  return `export const f = (q) => { let s = q; ${
    "s = s.replace(/a/, 'b').trim();\n".repeat(900)
  } return s; };`;
}

describe("a source analysis worker", () => {
  it("ends a running analysis when it is stopped", { ignore: !isDeno }, async () => {
    const worker = new Worker(WORKER_ENTRY, { type: "module" });
    const ask = (id: number, source: string, stop: Int32Array) =>
      new Promise<SourceAnalysisWorkerResponse>((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = reject;
        worker.postMessage({ id, source, stop });
      });
    try {
      const running = new Int32Array(new SharedArrayBuffer(4));
      assertEquals((await ask(1, "export const a = 1;", running)).ok, true);
      const stopped = new Int32Array(new SharedArrayBuffer(4));
      Atomics.store(stopped, 0, 1);
      const response = await ask(2, demandingSource(), stopped);
      assertEquals(response, { id: 2, ok: false, error: "ResolutionStoppedError" });
    } finally {
      worker.terminate();
    }
  });
});
