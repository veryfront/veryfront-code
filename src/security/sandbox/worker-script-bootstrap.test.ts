import "#veryfront/schemas/_test-setup.ts";
import { readTextFile } from "#veryfront/platform/compat/fs.ts";
import { fromFileUrl } from "#veryfront/platform/compat/path/index.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

describe("worker-script bootstrap source", () => {
  it("preloads host environment access before project modules", async () => {
    const source = await readTextFile(
      fromFileUrl(new URL("./worker-script.ts", import.meta.url)),
    );
    const envImport = 'import "#veryfront/platform/compat/process/env.ts";';
    const envIndex = source.indexOf(envImport);
    assertEquals(
      envIndex >= 0,
      true,
      "worker-script.ts must side-effect import the host env primordials",
    );

    const otherImportIndexes = [...source.matchAll(/^import (?!type )[^\n]*$/gm)]
      .map((match) => match.index!)
      .filter((index) => index !== envIndex);
    assertEquals(
      otherImportIndexes.length > 0,
      true,
      "worker-script.ts must still carry the value imports this ordering guards",
    );
    assertEquals(
      otherImportIndexes.every((index) => envIndex < index),
      true,
      "the host-environment primordial capture must be the first evaluated import in worker-script.ts, before any module that project code can influence",
    );
  });

  it("loads its modules once their failure reaches the host, and before any request", async () => {
    const source = await readTextFile(
      fromFileUrl(new URL("./worker-script.ts", import.meta.url)),
    );
    const bootstrap = source.slice(source.indexOf("async function startFromBootstrap"));
    const steps = [
      "installWorkerExitNotifier();",
      'await import("#veryfront/server/project-env/storage.ts")',
      'await import("./worker-agent-support.ts")',
      "apply(messagePortStart, port, []);",
    ].map((step) => bootstrap.indexOf(step));
    assertEquals(steps.includes(-1), false);
    assertEquals(steps, steps.toSorted((left, right) => left - right));
  });

  it("refuses agent code before anything that it imports runs", async () => {
    for (
      const path of [
        "agent/hosted/worker-model-bridge.ts",
        "agent/index.ts",
        "agent/runtime/host-model-resolver.ts",
        "agent/runtime/model-resolution.ts",
        "agent/runtime/model-transport.ts",
        "extensions/builtin-extensions.ts",
        "provider/local/model-runtime-adapter.ts",
        "provider/model-registry.ts",
        "provider/veryfront-cloud/provider.ts",
        "skill/registry.ts",
      ]
    ) {
      const source = await readTextFile(
        fromFileUrl(new URL(`../../${path}`, import.meta.url)),
      );
      assertEquals(
        /^(?:import|export) (?!type ).*$/m.exec(source)?.[0],
        'import "#veryfront/agent/runtime/agent-code-required.ts";',
        path,
      );
    }
  });
});
