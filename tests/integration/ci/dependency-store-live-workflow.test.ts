import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";
import { fileURLToPath } from "node:url";
import { relative, resolve } from "node:path";
import { listTestFiles } from "../../test-file-utils.mjs";

const LIVE_FILE = "tests/integration/transforms/dependency-store.live.ts";
const ROOT = new URL("../../../", import.meta.url);

describe("dependency store live test isolation", () => {
  it("keeps real registry calls out of ordinary suite discovery", async () => {
    const root = resolve(fileURLToPath(ROOT));
    const files = listTestFiles(["tests"], root).map((file) =>
      relative(root, file).replaceAll("\\", "/")
    );
    assertEquals(files.includes(LIVE_FILE), false);
    assertEquals(
      files.includes("tests/integration/transforms/dependency-store-source.test.ts"),
      true,
    );
    const config = JSON.parse(await Deno.readTextFile(new URL("deno.json", ROOT)));
    assert(config.tasks["test:dependency-store-live"].includes(LIVE_FILE));
    for (const [name, command] of Object.entries(config.tasks)) {
      if (name === "test:dependency-store-live") continue;
      assertEquals(String(command).includes(LIVE_FILE), false, name);
      assertEquals(String(command).includes("test:dependency-store-live"), false, name);
    }
  });

  it("runs only on a schedule or manual dispatch with no secrets", async () => {
    const workflow = parse(
      await Deno.readTextFile(new URL(".github/workflows/dependency-store-live.yml", ROOT)),
    ) as { on: Record<string, unknown>; jobs: Record<string, { steps: { run?: string }[] }> };
    assertEquals(Object.keys(workflow.on).sort(), ["schedule", "workflow_dispatch"]);
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
    assert(steps.some((step) => step.run === "deno task test:dependency-store-live"));
    assertEquals(JSON.stringify(workflow).includes("secrets."), false);
  });
});
